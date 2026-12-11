begin;
set local lock_timeout = '5s';

alter table public.credit_card_invoices add column pluggy_statement jsonb;
alter table public.credit_card_invoices add constraint credit_card_invoices_pluggy_statement_check
  check (pluggy_statement is null or (
    jsonb_typeof(pluggy_statement) = 'object'
    and coalesce(pluggy_statement->>'sourceKey','') ~ '^pluggy:[a-f0-9-]{36}:[a-f0-9-]{36}:bill:[a-f0-9-]{36}$'
    and coalesce(pluggy_statement->>'fingerprint','') ~ '^[a-f0-9]{64}$'
  ));
create unique index credit_card_invoices_pluggy_source_unique
  on public.credit_card_invoices (user_id, (pluggy_statement->>'sourceKey')) where pluggy_statement is not null;

create function public.guard_pluggy_invoice_statement() returns trigger
language plpgsql security invoker set search_path = '' as $$
declare
  confirmation_owner name;
begin
  if tg_op = 'INSERT' then
    if new.pluggy_statement is null then return new; end if;
  elsif new.pluggy_statement is distinct from old.pluggy_statement then
    if new.pluggy_statement is null then
      raise exception 'Extrato de fatura exige confirmação MCP.' using errcode = '42501';
    end if;
  else
    if old.pluggy_statement is not null then
      if (new.user_id,new.credit_card_id,new.reference_month,new.due_date,new.closing_date,new.paid_amount,new.paid_at,new.status)
        is distinct from
         (old.user_id,old.credit_card_id,old.reference_month,old.due_date,old.closing_date,old.paid_amount,old.paid_at,old.status) then
        raise exception 'Atualize os valores do extrato por uma conciliação aprovada.' using errcode = '42501';
      end if;
      -- Older purchase/reimbursement tools can still update the local breakdown.
      new.total_amount := old.total_amount;
    end if;
    return new;
  end if;
  select pg_get_userbyid(proowner) into confirmation_owner from pg_catalog.pg_proc
    where oid='public.mcp_confirm_pluggy_financial_reviews(uuid,uuid,text)'::regprocedure;
  if current_user is distinct from confirmation_owner then
    raise exception 'Extrato de fatura exige confirmação MCP.' using errcode = '42501';
  end if;
  return new;
end $$;
revoke all on function public.guard_pluggy_invoice_statement() from public,anon,authenticated;
create trigger guard_pluggy_invoice_statement before insert or update on public.credit_card_invoices
  for each row execute function public.guard_pluggy_invoice_statement();

create function public.guard_pluggy_invoice_payment_account() returns trigger
language plpgsql security invoker set search_path = '' as $$
declare statement jsonb;
begin
  if new.source_type is distinct from 'invoice_payment' or new.credit_card_invoice_id is null then return new; end if;
  if tg_op = 'UPDATE' and (new.amount,new.due_date,new.paid_at,new.status,new.source_type,new.credit_card_invoice_id)
    is not distinct from (old.amount,old.due_date,old.paid_at,old.status,old.source_type,old.credit_card_invoice_id) then return new; end if;
  select i.pluggy_statement into statement from public.credit_card_invoices i
    where i.id=new.credit_card_invoice_id and i.user_id=new.user_id for update;
  if statement is not null then
    raise exception 'Esta fatura já registra pagamentos do extrato Meu Pluggy.' using errcode = '42501';
  end if;
  return new;
end $$;
revoke all on function public.guard_pluggy_invoice_payment_account() from public,anon,authenticated;
create trigger guard_pluggy_invoice_payment_account before insert or update of amount,due_date,paid_at,status,source_type,credit_card_invoice_id
  on public.accounts_payable for each row execute function public.guard_pluggy_invoice_payment_account();

create function public.mcp_apply_pluggy_invoice_v1(p_user_id uuid, p_source_key text, p_version text, p_invoice jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  card public.credit_cards%rowtype;
  official public.credit_card_invoices%rowtype;
  prior public.credit_card_invoices%rowtype;
  statement jsonb := p_invoice->'statement';
  reference_day date := (p_invoice->>'referenceMonth')::date;
  due date := (statement->>'dueDate')::date;
  closing date := (statement->>'closingDate')::date;
  captured timestamptz := (statement->>'capturedAt')::timestamptz;
  total_cents numeric := (statement->>'totalCents')::numeric;
  paid_cents numeric := (statement->>'paidCents')::numeric;
  actual_paid numeric;
  payment_date date;
  due_month date;
  payment_count integer;
  paid_payables numeric;
  invoice_status public.invoice_status;
  outcome jsonb;
begin
  if p_user_id is null or coalesce(p_source_key,'') !~ '^pluggy:[a-f0-9-]{36}:[a-f0-9-]{36}:bill:[a-f0-9-]{36}$'
    or coalesce(p_version,'') !~ '^[a-f0-9]{64}$' or jsonb_typeof(statement) is distinct from 'object'
    or statement->>'sourceKey' is distinct from p_source_key or statement->>'fingerprint' is distinct from p_version
    or reference_day is null or extract(day from reference_day)<>1 or due is null or captured is null
    or (closing is not null and (closing>due or due-closing>45))
    or total_cents is null or total_cents<>trunc(total_cents) or total_cents not between 0 and 99999999999999
    or paid_cents is null or paid_cents<>trunc(paid_cents) or paid_cents not between 0 and 99999999999999
    or jsonb_typeof(statement->'payments') is distinct from 'array'
  then raise exception 'Extrato de fatura inválido.' using errcode='22023'; end if;

  payment_count := jsonb_array_length(statement->'payments');
  if payment_count>500 or exists(select 1 from jsonb_array_elements(statement->'payments') p
    where nullif(p->>'id','') is null or (p->>'date')::date is null
      or jsonb_typeof(p->'amountCents') is distinct from 'number'
      or (p->>'amountCents')::numeric <= 0 or (p->>'amountCents')::numeric <> trunc((p->>'amountCents')::numeric))
    or (select count(distinct p->>'id') from jsonb_array_elements(statement->'payments') p)<>payment_count
  then raise exception 'Pagamentos do extrato inválidos.' using errcode='22023'; end if;
  select coalesce(sum((p->>'amountCents')::numeric),0), max((p->>'date')::date)
    into actual_paid,payment_date from jsonb_array_elements(statement->'payments') p;
  if actual_paid is distinct from paid_cents then raise exception 'Total dos pagamentos divergente.' using errcode='22023'; end if;

  select * into card from public.credit_cards c where c.user_id=p_user_id and c.id=(p_invoice->>'cardId')::uuid and c.is_active for update;
  if not found then raise exception 'Cartão indisponível.' using errcode='42501'; end if;
  if card.updated_at is distinct from (p_invoice->>'cardVersion')::timestamptz then
    raise exception 'Cartão alterado.' using errcode='40001';
  end if;

  select * into official from public.credit_card_invoices i
    where i.user_id=p_user_id and i.pluggy_statement is not null and i.pluggy_statement->>'sourceKey'=p_source_key for update;
  if found then
    if official.credit_card_id<>card.id or official.due_date<>due or official.reference_month<>reference_day or official.archived_at is not null then
      raise exception 'A origem já está associada a outro ciclo.' using errcode='23505';
    end if;
    if official.pluggy_statement->>'fingerprint'=p_version then
      return jsonb_build_object('invoiceId',official.id,'reused',true,'financialWrites',0);
    end if;
    if captured<(official.pluggy_statement->>'capturedAt')::timestamptz then
      raise exception 'Extrato anterior à última revisão.' using errcode='40001';
    end if;
  end if;

  if exists(select 1 from public.credit_card_invoices i where i.user_id=p_user_id and i.pluggy_statement is not null
      and i.pluggy_statement->>'sourceKey'<>p_source_key
      and split_part(i.pluggy_statement->>'sourceKey',':',2)=split_part(p_source_key,':',2)
      and split_part(i.pluggy_statement->>'sourceKey',':',3)=split_part(p_source_key,':',3)
      and exists(select 1 from jsonb_array_elements(i.pluggy_statement->'payments') existing
        join jsonb_array_elements(statement->'payments') incoming on incoming->>'id'=existing->>'id')) then
    raise exception 'Pagamento já registrado em outro ciclo.' using errcode='23505';
  end if;
  if p_invoice->>'targetId' is null then
    if exists(select 1 from public.credit_card_invoices i where i.user_id=p_user_id and i.credit_card_id=card.id
        and (i.reference_month=reference_day or i.due_date=due)) then
      raise exception 'Já existe fatura para o ciclo.' using errcode='23505';
    end if;
    if closing is not null then
      if date_trunc('month',closing)::date<>reference_day then raise exception 'Referência e fechamento divergentes.' using errcode='22023'; end if;
    else
      if card.due_day not between 1 and 31 or card.closing_day not between 1 and 31 or card.due_day is null or card.closing_day is null then
        raise exception 'Calendário do cartão indisponível.' using errcode='22023'; end if;
      due_month := (reference_day + case when card.due_day<=card.closing_day then interval '1 month' else interval '0 months' end)::date;
      if due is distinct from least(due_month+(card.due_day-1), (due_month+interval '1 month - 1 day')::date) then
        raise exception 'Vencimento fora do calendário do cartão.' using errcode='22023'; end if;
    end if;
  else
    select * into official from public.credit_card_invoices i where i.user_id=p_user_id
      and i.id=(p_invoice->>'targetId')::uuid and i.credit_card_id=card.id for update;
    if not found then raise exception 'Fatura indisponível.' using errcode='42501'; end if;
    if official.archived_at is not null or official.status::text in ('paid','canceled','cancelled')
      or official.updated_at is distinct from (p_invoice->>'targetVersion')::timestamptz
      or official.due_date<>due or official.reference_month<>reference_day
      or (official.pluggy_statement is not null and official.pluggy_statement->>'sourceKey' is distinct from p_source_key)
      or exists(select 1 from public.credit_card_invoices i where i.user_id=p_user_id and i.credit_card_id=card.id and i.due_date=due and i.id<>official.id)
    then raise exception 'Fatura alterada, protegida ou divergente.' using errcode='40001'; end if;
    select coalesce(sum(a.amount),0)*100 into paid_payables from public.accounts_payable a
      where a.user_id=p_user_id and a.credit_card_invoice_id=official.id and a.source_type='invoice_payment'
        and a.status='paid' and a.archived_at is null;
    if paid_cents<official.paid_amount*100 or paid_payables>official.paid_amount*100 then
      raise exception 'Há pagamentos oficiais que exigem revisão.' using errcode='40001'; end if;
    prior := official;
  end if;

  invoice_status := case when paid_cents>0 and paid_cents>=total_cents then 'paid'::public.invoice_status
    when paid_cents>0 then 'partial'::public.invoice_status else coalesce(prior.status,'open'::public.invoice_status) end;
  if p_invoice->>'targetId' is null then
    insert into public.credit_card_invoices(user_id,credit_card_id,reference_month,due_date,closing_date,status,total_amount,paid_amount,paid_at,pluggy_statement)
      values(p_user_id,card.id,reference_day,due,closing,invoice_status,total_cents/100,paid_cents/100,payment_date::timestamp at time zone 'UTC',statement) returning * into official;
  else
    update public.credit_card_invoices i set closing_date=coalesce(closing,i.closing_date),status=invoice_status,total_amount=total_cents/100,
      paid_amount=paid_cents/100,paid_at=payment_date::timestamp at time zone 'UTC',pluggy_statement=statement
      where i.id=prior.id and i.user_id=p_user_id returning * into official;
  end if;
  outcome := jsonb_build_object('invoiceId',official.id,'created',prior.id is null,'totalCents',total_cents,'paidCents',paid_cents,
    'outstandingCents',greatest(total_cents-paid_cents,0),'status',official.status,'financialWrites',1);
  insert into public.audit_logs(user_id,module,record_id,action,old_value,new_value,metadata)
  values(p_user_id,'credit_card_invoices',official.id,'apply_pluggy_statement',
    case when prior.id is not null then jsonb_build_object('total',prior.total_amount,'paid',prior.paid_amount,'status',prior.status,'statement',prior.pluggy_statement) end,
    outcome,jsonb_build_object('sourceKey',p_source_key,'fingerprint',p_version));
  return outcome;
end $$;
revoke all on function public.mcp_apply_pluggy_invoice_v1(uuid,text,text,jsonb) from public,anon,authenticated,service_role;

-- Called by the signed import-confirmation RPC. Only the source ledger and
-- audit are written. The existing receipt and reimbursement stay canonical.
create or replace function public.mcp_link_import_receipt_v1(
  p_user_id uuid,
  p_source_key text,
  p_expected_updated_at timestamptz,
  p_receipt jsonb
)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  entry public.import_rows%rowtype;
  receipt public.income_sources%rowtype;
  original jsonb;
  source_date date;
  recorded_date date;
  amount_cents numeric;
  reason text := btrim(p_receipt->>'reason');
  outcome jsonb;
begin
  if p_user_id is null or p_source_key is null or p_expected_updated_at is null
    or jsonb_typeof(p_receipt) is distinct from 'object' or coalesce(length(reason),0) not between 3 and 300
  then raise exception 'Confirmação de recebimento inválida.' using errcode='22023'; end if;
  perform pg_advisory_xact_lock(hashtextextended('pluggy:'||p_user_id::text,0));
  select * into entry from public.import_rows r where r.user_id=p_user_id
    and r.mapped_data->>'source'='pluggy' and r.mapped_data->>'source_key'=p_source_key for update;
  if not found or entry.updated_at is distinct from p_expected_updated_at then
    raise exception 'A origem do crédito foi alterada.' using errcode='40001';
  end if;
  if entry.target_entity_id is not null or entry.mapped_data->>'state' in ('reconciled','invoice_payment','own_transfer') then
    raise exception 'A origem do crédito já foi conciliada.' using errcode='23505';
  end if;
  original := entry.mapped_data->'latest_raw';
  if entry.mapped_data->>'account_type' is distinct from 'BANK' or original->>'type' is distinct from 'CREDIT'
    or original->>'status' is distinct from 'POSTED' or original->>'currencyCode' is distinct from 'BRL'
    or upper(btrim(original->>'operationType')) in ('PAGAMENTO_FATURA','ESTORNO','CASHBACK')
  then raise exception 'Origem incompatível com o recebimento.' using errcode='42501'; end if;
  source_date := left(original->>'date',10)::date;
  amount_cents := round((original->>'amount')::numeric * 100);
  if source_date is null or amount_cents is null or amount_cents <= 0
    or source_date is distinct from (p_receipt->>'sourceDate')::date
    or amount_cents is distinct from (p_receipt->>'amountCents')::numeric
  then raise exception 'A data ou o valor da origem foi alterado.' using errcode='40001'; end if;

  select * into receipt from public.income_sources i where i.id=(p_receipt->>'id')::uuid and i.user_id=p_user_id
    and i.archived_at is null and i.status='received' for update;
  if not found then raise exception 'Recebimento indisponível.' using errcode='42501'; end if;
  recorded_date := coalesce(receipt.received_date,(receipt.received_at at time zone 'UTC')::date);
  if receipt.updated_at is distinct from (p_receipt->>'version')::timestamptz or recorded_date is null
    or recorded_date=source_date or recorded_date is distinct from (p_receipt->>'recordedDate')::date
    or round(receipt.amount * 100) is distinct from amount_cents
  then raise exception 'O recebimento foi alterado.' using errcode='40001'; end if;
  if exists(select 1 from public.import_rows r where r.user_id=p_user_id
    and r.mapped_data->>'source'='pluggy' and r.target_entity_type='income_sources' and r.target_entity_id=receipt.id)
  then raise exception 'O recebimento já foi conciliado com uma origem Meu Pluggy.' using errcode='23505'; end if;

  update public.import_rows set status='skipped',target_entity_type='income_sources',target_entity_id=receipt.id,
    mapped_data=entry.mapped_data||jsonb_build_object('state','reconciled','reviewed',true,'linked_raw',original,
      'receipt_reconciliation',jsonb_build_object('sourceDate',source_date,'recordedDate',recorded_date,'reason',reason))
  where id=entry.id and user_id=p_user_id;
  outcome := jsonb_build_object('state','reconciled','target','income_sources','targetId',receipt.id,
    'sourceDate',source_date,'recordedDate',recorded_date,'amountCents',amount_cents,'financialWrites',0,'reimbursementDeduction',0);
  insert into public.audit_logs(user_id,module,record_id,action,old_value,new_value,metadata)
  values(p_user_id,'imports',entry.id,'reconcile_receipt_date_discrepancy',
    jsonb_build_object('state',entry.mapped_data->>'state','targetId',entry.target_entity_id),outcome,
    jsonb_build_object('sourceKey',p_source_key,'reason',reason));
  return outcome;
end $$;

revoke all on function public.mcp_link_import_receipt_v1(uuid,text,timestamptz,jsonb) from public,anon,authenticated,service_role;

create function public.mcp_confirm_pluggy_financial_reviews(p_user_id uuid,p_request_id uuid,p_signature text)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
  proposal public.mcp_action_requests%rowtype;
  item jsonb;
  outcome jsonb;
  results jsonb := '[]'::jsonb;
  code text;
begin
  select * into proposal from public.mcp_action_requests r where r.id=p_request_id and r.user_id=p_user_id
    and r.tool_name='hub_prepare_import_reviews' for update;
  if not found or proposal.intent_signature is distinct from p_signature then
    raise exception 'Proposta inválida.' using errcode='42501';
  end if;
  if proposal.status='completed' then return proposal.result; end if;
  if proposal.status<>'pending' or proposal.expires_at<=clock_timestamp() then
    raise exception 'Proposta vencida.' using errcode='22023';
  end if;
  if jsonb_typeof(proposal.arguments->'items') is distinct from 'array' then
    raise exception 'Itens inválidos.' using errcode='22023';
  end if;
  if jsonb_array_length(proposal.arguments->'items') not between 1 and 20 or exists (
    select 1 from jsonb_array_elements(proposal.arguments->'items') v
    where coalesce(v->>'source','') not in ('pluggy_invoice','pluggy_receipt') or nullif(v->>'sourceKey','') is null
  ) then raise exception 'Itens inválidos.' using errcode='22023'; end if;

  perform pg_advisory_xact_lock(hashtextextended('pluggy:'||p_user_id::text,0));
  for item in select value from jsonb_array_elements(proposal.arguments->'items') loop
    begin
      if item->>'source'='pluggy_invoice' then
        outcome := public.mcp_apply_pluggy_invoice_v1(p_user_id,item->>'sourceKey',item->>'expectedUpdatedAt',item->'invoice');
      else
        outcome := public.mcp_link_import_receipt_v1(p_user_id,item->>'sourceKey',(item->>'expectedUpdatedAt')::timestamptz,item->'receipt');
      end if;
      results := results || jsonb_build_array(jsonb_build_object('sourceKey',item->>'sourceKey','ok',true,'result',outcome));
    exception when others then
      get stacked diagnostics code=returned_sqlstate;
      results := results || jsonb_build_array(jsonb_build_object('sourceKey',item->>'sourceKey','ok',false,'code',code,'error',case code
        when '40001' then 'Origem ou registro oficial mudou. Confira os valores e prepare outra proposta.'
        when '23505' then 'Ciclo ou pagamento já registrado, ou recebimento já conciliado.'
        when '42501' then 'Referência indisponível para o proprietário ou incompatível com a origem.'
        when '55P03' then 'Outra operação está usando os registros. Consulte novamente e prepare outra proposta.'
        else 'Operação rejeitada pelas regras do Hub. Confira o ciclo ou o recebimento.' end));
    end;
  end loop;
  outcome := jsonb_build_object('confirmationId',p_request_id,'items',results);
  update public.mcp_action_requests set status='completed',result=outcome,approved_at=clock_timestamp(),
    completed_at=clock_timestamp(),decided_by=p_user_id where id=p_request_id and user_id=p_user_id;
  return outcome;
end $$;
revoke all on function public.mcp_confirm_pluggy_financial_reviews(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.mcp_confirm_pluggy_financial_reviews(uuid,uuid,text) to service_role;

create or replace function public.mcp_recalculate_invoice_totals_v1(p_user_id uuid,p_invoice_id uuid,p_allow_paid boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  invoice public.credit_card_invoices%rowtype;
  total numeric;
  personal numeric;
  reimbursable numeric;
  third_party numeric;
begin
  select * into invoice from public.credit_card_invoices where id=p_invoice_id and user_id=p_user_id and archived_at is null for update;
  if not found then raise exception 'Fatura não encontrada ou arquivada.' using errcode='22023'; end if;
  if invoice.status::text in ('canceled','cancelled') then raise exception 'Fatura cancelada não pode receber lançamentos.' using errcode='22023'; end if;
  if invoice.status='paid' and not p_allow_paid then raise exception 'Alterar lançamento de fatura quitada exige confirmação explícita.' using errcode='22023'; end if;

  select coalesce(sum(amount),0),
    coalesce(sum(amount) filter (where ownership_type::text='personal'),0),
    coalesce(sum(amount) filter (where is_reimbursable),0),
    coalesce(sum(amount) filter (where ownership_type::text in ('third_party','shared','family')),0)
  into total,personal,reimbursable,third_party
  from public.credit_card_transactions where user_id=p_user_id and invoice_id=p_invoice_id and archived_at is null;

  if invoice.pluggy_statement is not null then total:=invoice.total_amount; end if;
  update public.credit_card_invoices set total_amount=round(total,2),personal_amount=round(personal,2),
    reimbursable_amount=round(reimbursable,2),third_party_amount=round(third_party,2),updated_at=clock_timestamp()
    where id=p_invoice_id and user_id=p_user_id;
  return jsonb_build_object('invoiceId',p_invoice_id,'totalAmount',round(total,2),'personalAmount',round(personal,2),
    'reimbursableAmount',round(reimbursable,2),'thirdPartyAmount',round(third_party,2));
end $$;
revoke all on function public.mcp_recalculate_invoice_totals_v1(uuid,uuid,boolean) from public,anon,authenticated;
grant execute on function public.mcp_recalculate_invoice_totals_v1(uuid,uuid,boolean) to service_role;

commit;
