begin;
set local lock_timeout = '5s';

alter table public.reimbursements add column compensated_amount numeric(14,2) not null default 0
  check (compensated_amount >= 0 and compensated_amount <= expected_amount);

alter table public.mcp_action_requests drop constraint if exists mcp_action_requests_tool_name_check;
alter table public.mcp_action_requests add constraint mcp_action_requests_tool_name_check check (tool_name in (
  'hub_create_planned_purchase','hub_update_planned_purchase','hub_create_goal','hub_update_goal',
  'hub_prepare_import_reviews','hub_prepare_reimbursement_settlement'
));

create function public.reimbursement_settlement_open(p_row public.reimbursements, p_date date, p_principal_only boolean)
returns numeric language plpgsql immutable security invoker set search_path = '' as $$
declare
  principal numeric := greatest(p_row.expected_amount-p_row.received_amount-p_row.compensated_amount,0);
  start_date date := coalesce(p_row.interest_start_date,p_row.expected_date+1);
  periods numeric;
begin
  if p_principal_only or principal<=0 or not coalesce(p_row.late_interest_enabled,false) or start_date is null
      or p_date<start_date or p_row.status::text not in ('expected','partial','late','overdue') then return principal; end if;
  periods := case when p_row.late_interest_frequency::text='daily' then p_date-start_date+1
    else greatest(ceil((p_date-start_date+1)/30.0),1) end;
  return principal+round(principal*greatest(coalesce(p_row.late_interest_rate,0),0)*periods/100,2)+greatest(coalesce(p_row.late_fee_amount,0),0);
end $$;
revoke all on function public.reimbursement_settlement_open(public.reimbursements,date,boolean) from public,anon;
grant execute on function public.reimbursement_settlement_open(public.reimbursements,date,boolean) to authenticated;

create function public.guard_reimbursement_compensation() returns trigger
language plpgsql security invoker set search_path = '' as $$
declare
  settlement_owner name;
begin
  if tg_op='INSERT' then
    if new.compensated_amount<>0 then raise exception 'Compensação exige proposta aprovada.' using errcode='42501'; end if;
    return new;
  end if;
  if new.compensated_amount is distinct from old.compensated_amount then
    select pg_get_userbyid(proowner) into settlement_owner from pg_catalog.pg_proc
      where oid='public.mcp_confirm_reimbursement_settlement(uuid,uuid,text)'::regprocedure;
    if current_user is distinct from settlement_owner or new.compensated_amount<old.compensated_amount
      or new.compensated_amount+new.received_amount>new.expected_amount
    then raise exception 'Compensação exige proposta aprovada.' using errcode='42501'; end if;
  elsif old.compensated_amount>0 and new.received_amount is distinct from old.received_amount then
    if new.received_amount<old.received_amount or new.received_amount-old.received_amount >
        public.reimbursement_settlement_open(old,coalesce(new.received_date,(now() at time zone 'America/Cuiaba')::date),false)
    then raise exception 'Pagamento incompatível com o saldo após compensação.' using errcode='22023'; end if;
  end if;
  if new.compensated_amount>0 and new.status::text in ('expected','partial','late','overdue')
    and new.compensated_amount+new.received_amount>=new.expected_amount then new.status:='received'; end if;
  return new;
end $$;
revoke all on function public.guard_reimbursement_compensation() from public,anon,authenticated;
create trigger guard_reimbursement_compensation before insert or update on public.reimbursements
  for each row execute function public.guard_reimbursement_compensation();

create function public.mcp_confirm_reimbursement_settlement(p_user_id uuid,p_request_id uuid,p_signature text)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
  proposal public.mcp_action_requests%rowtype;
  previous public.mcp_action_requests%rowtype;
  item public.reimbursements%rowtype;
  updated public.reimbursements%rowtype;
  source_row public.import_rows%rowtype;
  source_raw jsonb;
  input jsonb;
  title jsonb;
  results jsonb := '[]'::jsonb;
  outcome jsonb;
  mode text;
  person uuid;
  effective date;
  full_amount numeric;
  allocated numeric;
  incoming uuid;
  origin jsonb;
  expense jsonb;
  expense_id uuid;
  expense_version timestamptz;
  expense_amount numeric;
  used_amount numeric;
  latest_cash numeric;
  latest_compensation numeric;
  sorted_ids uuid[];
begin
  select * into proposal from public.mcp_action_requests r where r.id=p_request_id and r.user_id=p_user_id
    and r.tool_name='hub_prepare_reimbursement_settlement' for update;
  if not found or proposal.intent_signature is distinct from p_signature then
    raise exception 'Proposta inválida.' using errcode='42501'; end if;
  if proposal.status='completed' then return proposal.result; end if;
  if proposal.status<>'pending' or proposal.expires_at<=clock_timestamp() then
    raise exception 'Proposta vencida.' using errcode='22023'; end if;

  input:=proposal.arguments;
  mode:=input->>'kind';
  person:=(input->>'personId')::uuid;
  effective:=(input->>'effectiveDate')::date;
  full_amount:=(input->>'amountCents')::numeric/100;
  origin:=input->'bankSource';
  expense:=input->'expense';
  if coalesce(mode,'') not in ('payment','compensation') or effective is null or person is null
    or coalesce(input->>'idempotencyKey','') !~ '^[a-zA-Z0-9][a-zA-Z0-9._:-]{7,99}$'
    or full_amount is null or full_amount<=0 or full_amount<>round(full_amount,2)
    or jsonb_typeof(input->'titles') is distinct from 'array'
  then raise exception 'Quebra-de-pagamento inválida.' using errcode='22023'; end if;
  if jsonb_array_length(input->'titles') not between 1 and 50 then
    raise exception 'Selecione os títulos em aberto.' using errcode='22023'; end if;
  if (select sum((v->>'amountCents')::numeric) from jsonb_array_elements(input->'titles') v) is distinct from full_amount*100
    or exists(select 1 from jsonb_array_elements(input->'titles') v where v->>'id' is null
      or (v->>'amountCents')::numeric is null or (v->>'amountCents')::numeric<=0
      or (v->>'amountCents')::numeric<>trunc((v->>'amountCents')::numeric))
  then raise exception 'Distribuição inválida.' using errcode='22023'; end if;
  select array_agg(distinct (v->>'id')::uuid order by (v->>'id')::uuid) into sorted_ids
    from jsonb_array_elements(input->'titles') v;
  if cardinality(sorted_ids)<>jsonb_array_length(input->'titles') then
    raise exception 'Selecione títulos distintos.' using errcode='22023'; end if;
  if not exists(select 1 from public.people where id=person and user_id=p_user_id) then
    raise exception 'Pessoa indisponível.' using errcode='42501'; end if;

  if jsonb_typeof(origin)='object' then
    perform pg_advisory_xact_lock(hashtextextended('pluggy:'||p_user_id::text,0));
  end if;
  perform pg_advisory_xact_lock(hashtextextended('reimbursement-settlement:'||p_user_id::text,0));
  select * into previous from public.mcp_action_requests r where r.user_id=p_user_id and r.id<>p_request_id
    and r.tool_name='hub_prepare_reimbursement_settlement' and r.status='completed'
    and r.arguments->>'idempotencyKey'=input->>'idempotencyKey'
    and r.result->>'idempotentReplay'='false' order by r.completed_at limit 1;
  if found then
    if previous.arguments is distinct from input then raise exception 'Chave de idempotência já utilizada.' using errcode='23505'; end if;
    outcome:=previous.result||jsonb_build_object('idempotentReplay',true);
    update public.mcp_action_requests set status='completed',result=outcome,approved_at=clock_timestamp(),
      completed_at=clock_timestamp(),decided_by=p_user_id where id=p_request_id;
    return outcome;
  end if;

  if mode='payment' and jsonb_typeof(expense)='object' then
    raise exception 'Despesa incompatível com recebimento.' using errcode='22023'; end if;
  if mode='compensation' then
    if jsonb_typeof(expense) is distinct from 'object' or jsonb_typeof(origin)='object'
      or length(coalesce(btrim(input->>'notes'),''))<3 then
      raise exception 'Compensação exige despesa e justificativa.' using errcode='22023'; end if;
    expense_id:=(expense->>'id')::uuid;
    if expense->>'table'='accounts_payable' then
      select a.amount,a.updated_at into expense_amount,expense_version from public.accounts_payable a
      where a.user_id=p_user_id and a.id=expense_id and a.archived_at is null
        and a.source_type is distinct from 'invoice_payment' and a.credit_card_transaction_id is null
        and a.status::text not in ('canceled','cancelled') for update;
    elsif expense->>'table'='credit_card_transactions' then
      select c.amount,c.updated_at into expense_amount,expense_version from public.credit_card_transactions c
      where c.user_id=p_user_id and c.id=expense_id and c.archived_at is null for update;
    end if;
    if expense_amount is null or expense_version is distinct from (expense->>'expectedUpdatedAt')::timestamptz then
      raise exception 'Despesa indisponível ou alterada.' using errcode='40001'; end if;
    select coalesce(sum((r.arguments->>'amountCents')::numeric/100),0) into used_amount
      from public.mcp_action_requests r where r.user_id=p_user_id and r.tool_name='hub_prepare_reimbursement_settlement'
        and r.status='completed' and r.arguments->>'kind'='compensation' and r.result->>'idempotentReplay'='false'
        and r.arguments->'expense'->>'table'=expense->>'table' and r.arguments->'expense'->>'id'=expense_id::text;
    if used_amount+full_amount>expense_amount then
      raise exception 'A despesa já foi compensada para este valor.' using errcode='23505'; end if;
  elsif jsonb_typeof(origin)='object' then
    select * into source_row from public.import_rows r where r.user_id=p_user_id
      and r.mapped_data->>'source'='pluggy' and r.mapped_data->>'source_key'=origin->>'sourceKey' for update;
    if not found or source_row.updated_at is distinct from (origin->>'expectedUpdatedAt')::timestamptz then
      raise exception 'Origem bancária alterada.' using errcode='40001'; end if;
    if source_row.target_entity_id is not null or source_row.mapped_data->>'state' in ('reconciled','invoice_payment','own_transfer') then
      raise exception 'Origem bancária já conciliada.' using errcode='23505'; end if;
    source_raw:=source_row.mapped_data->'latest_raw';
    if source_row.mapped_data->>'account_type' is distinct from 'BANK' or source_raw->>'status' is distinct from 'POSTED'
      or source_raw->>'currencyCode' is distinct from 'BRL' or source_raw->>'type' is distinct from 'CREDIT'
      or upper(btrim(source_raw->>'operationType')) in ('PAGAMENTO_FATURA','ESTORNO','CASHBACK')
      or (source_raw->>'amount')::numeric is distinct from full_amount or left(source_raw->>'date',10)::date is distinct from effective
    then raise exception 'Origem bancária incompatível.' using errcode='22023'; end if;
  end if;

  -- Locks are taken in ID order so overlapping proposals cannot cross-lock titles.
  perform 1 from public.reimbursements r where r.user_id=p_user_id and r.id=any(sorted_ids) order by r.id for update;
  for title in select value from jsonb_array_elements(input->'titles') loop
    select * into item from public.reimbursements r where r.id=(title->>'id')::uuid and r.user_id=p_user_id
      and r.person_id=person and r.archived_at is null;
    allocated:=(title->>'amountCents')::numeric/100;
    if not found or item.updated_at is distinct from (title->>'expectedUpdatedAt')::timestamptz
      or item.status::text not in ('expected','partial','late','overdue')
      or allocated>public.reimbursement_settlement_open(item,effective,mode='compensation')
    then raise exception 'Título indisponível, alterado ou com saldo insuficiente.' using errcode='40001'; end if;
    if mode='compensation' and (case when expense->>'table'='accounts_payable' then item.account_payable_id else item.credit_card_transaction_id end)=expense_id then
      raise exception 'A despesa de compensação deve ser distinta.' using errcode='22023'; end if;
    if mode='payment' and incoming is null then
      insert into public.income_sources(user_id,person_id,name,description,source_type,inflow_kind,amount,
        expected_date,received_date,received_at,status,confidence,notes,linked_payment_type,linked_payment_id,linked_module,
        linked_record_id,is_generated,linked_reimbursement_id)
      values(p_user_id,person,'Pagamento único de reembolso',
        'Recebimento vinculado aos reembolsos selecionados.','reimbursement_received','reimbursement',full_amount,
        effective,effective,effective::timestamp at time zone 'UTC','received','high',
        concat_ws(E'\n',nullif(btrim(input->>'method'),''),nullif(btrim(input->>'notes'),'')),
        'reimbursement_receipt',item.id,'reimbursements',item.id,true,item.id) returning id into incoming;
      insert into public.audit_logs(user_id,module,record_id,action,new_value,metadata)
      values(p_user_id,'income_sources',incoming,'linked_entry_created',jsonb_build_object('amountCents',full_amount*100),
        jsonb_build_object('source','mcp','confirmationId',p_request_id,'reimbursementIds',sorted_ids));
    end if;
    latest_cash:=item.received_amount+case when mode='payment' then allocated else 0 end;
    latest_compensation:=item.compensated_amount+case when mode='compensation' then allocated else 0 end;
    update public.reimbursements r set received_amount=latest_cash,compensated_amount=latest_compensation,
      received_date=case when mode='payment' then effective else r.received_date end,
      received_at=case when mode='payment' then effective::timestamp at time zone 'UTC' else r.received_at end,
      status=case when latest_cash+latest_compensation>=r.expected_amount then 'received'::public.expected_status else 'partial'::public.expected_status end,
      income_source_id=coalesce(r.income_source_id,incoming)
      where r.id=item.id and r.user_id=p_user_id returning * into updated;
    if updated.credit_card_transaction_id is not null then
      update public.credit_card_transactions c set reimbursement_status=case when updated.status='received' then 'received' else 'partial' end
        where c.id=updated.credit_card_transaction_id and c.user_id=p_user_id and c.archived_at is null
          and (c.reimbursement_id is null or c.reimbursement_id=updated.id);
    end if;
    results:=results||jsonb_build_array(jsonb_build_object('id',item.id,'appliedCents',allocated*100,
      'openCents',public.reimbursement_settlement_open(updated,effective,false)*100,'status',updated.status));
    insert into public.audit_logs(user_id,module,record_id,action,old_value,new_value,metadata)
    values(p_user_id,'reimbursements',item.id,case when mode='payment' then 'bulk_reimbursement_receipt' else 'reimbursement_compensation' end,
      to_jsonb(item),to_jsonb(updated),jsonb_build_object('source','mcp','confirmationId',p_request_id,'incomeSourceId',incoming,
        'appliedCents',allocated*100,'expense',expense,'reason',input->>'notes','effectiveDate',effective));
  end loop;

  if source_row.id is not null then
    update public.import_rows r set status='skipped',target_entity_type='income_sources',target_entity_id=incoming,
      mapped_data=source_row.mapped_data||jsonb_build_object('state','reconciled','reviewed',true,'linked_raw',source_raw)
      where r.id=source_row.id and r.user_id=p_user_id;
    insert into public.audit_logs(user_id,module,record_id,action,new_value,metadata)
    values(p_user_id,'imports',source_row.id,'reconcile_bulk_reimbursement_receipt',
      jsonb_build_object('incomeSourceId',incoming,'amountCents',full_amount*100),
      jsonb_build_object('sourceKey',origin->>'sourceKey','confirmationId',p_request_id));
  end if;
  outcome:=jsonb_build_object('confirmationId',p_request_id,'kind',mode,'amountCents',full_amount*100,'incomeSourceId',incoming,
    'bankSourceKey',origin->>'sourceKey','expense',expense,'titles',results,'newReimbursements',0,'idempotentReplay',false);
  update public.mcp_action_requests set status='completed',result=outcome,approved_at=clock_timestamp(),
    completed_at=clock_timestamp(),decided_by=p_user_id where id=p_request_id;
  return outcome;
end $$;
revoke all on function public.mcp_confirm_reimbursement_settlement(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.mcp_confirm_reimbursement_settlement(uuid,uuid,text) to service_role;

commit;
