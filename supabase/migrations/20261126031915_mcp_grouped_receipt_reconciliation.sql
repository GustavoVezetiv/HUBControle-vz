begin;
set local lock_timeout = '5s';

-- The import ledger keeps the first destination in its usual column and records
-- the full set of destinations in receipt_group. This guard makes that set
-- authoritative for overlap checks in both the existing and grouped link flows.
create function public.guard_pluggy_receipt_group_v1()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare
  old_group jsonb;
  new_group jsonb := new.mapped_data->'receipt_group';
  receipt_ids text[];
  group_owner name;
begin
  if tg_op = 'UPDATE' then
    old_group := old.mapped_data->'receipt_group';
    if old_group is not null and (
      old_group is distinct from new_group or old.user_id is distinct from new.user_id
      or old.target_entity_id is distinct from new.target_entity_id
      or old.target_entity_type is distinct from new.target_entity_type
      or old.mapped_data->>'source' is distinct from new.mapped_data->>'source'
      or old.mapped_data->>'source_key' is distinct from new.mapped_data->>'source_key'
      or new.mapped_data->>'state' is distinct from 'reconciled'
    ) then raise exception 'O vínculo agrupado existente deve ser preservado.' using errcode='42501'; end if;
    if old_group is not distinct from new_group and old.user_id is not distinct from new.user_id
      and old.target_entity_id is not distinct from new.target_entity_id
      and old.target_entity_type is not distinct from new.target_entity_type
      and old.mapped_data->>'source' is not distinct from new.mapped_data->>'source'
    then return new; end if;
  end if;

  if new_group is not null then
    select pg_get_userbyid(proowner) into group_owner from pg_catalog.pg_proc
      where oid='public.mcp_confirm_pluggy_financial_reviews(uuid,uuid,text)'::regprocedure;
    if current_user is distinct from group_owner or jsonb_typeof(new_group) is distinct from 'object'
      or new.mapped_data->>'source' is distinct from 'pluggy' or new.target_entity_type is distinct from 'income_sources'
      or new.target_entity_id is null or jsonb_typeof(new_group->'receiptIds') is distinct from 'array'
    then raise exception 'O vínculo agrupado exige proposta aprovada.' using errcode='42501'; end if;
    receipt_ids := array(select jsonb_array_elements_text(new_group->'receiptIds'));
  elsif new.mapped_data->>'source' = 'pluggy' and new.target_entity_type = 'income_sources' and new.target_entity_id is not null then
    receipt_ids := array[new.target_entity_id::text];
  else
    return new;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('pluggy:'||new.user_id::text,0));
  if exists (
    select 1 from public.import_rows r where r.user_id = new.user_id and r.id is distinct from new.id
      and r.mapped_data->>'source' = 'pluggy' and r.target_entity_type = 'income_sources'
      and (new_group is not null or r.mapped_data ? 'receipt_group')
      and (new_group is null or r.mapped_data#>>'{receipt_group,id}' is distinct from new_group->>'id')
      and (r.target_entity_id::text = any(receipt_ids) or r.mapped_data#>'{receipt_group,receiptIds}' ?| receipt_ids)
  ) then raise exception 'O recebimento já pertence a uma conciliação do Meu Pluggy.' using errcode='23505'; end if;
  return new;
end $$;
revoke all on function public.guard_pluggy_receipt_group_v1() from public,anon,authenticated;
create trigger guard_pluggy_receipt_group before insert or update of user_id,mapped_data,target_entity_id,target_entity_type
  on public.import_rows for each row execute function public.guard_pluggy_receipt_group_v1();

create function public.mcp_link_import_receipt_group_v1(p_user_id uuid,p_source_key text,p_group jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  entry public.import_rows%rowtype;
  receipt public.income_sources%rowtype;
  selected jsonb;
  original jsonb;
  source_count integer;
  receipt_count integer;
  source_ids uuid[] := '{}';
  receipt_ids uuid[] := '{}';
  source_total numeric := 0;
  receipt_total numeric := 0;
  cents numeric;
  source_date date;
  recorded_date date;
  reason text := btrim(p_group->>'reason');
  group_id uuid := gen_random_uuid();
  group_info jsonb;
  outcome jsonb;
begin
  if p_user_id is null or nullif(p_source_key,'') is null or coalesce(length(reason),0) not between 3 and 300
    or jsonb_typeof(p_group->'credits') is distinct from 'array'
    or jsonb_typeof(p_group->'receipts') is distinct from 'array'
  then raise exception 'Seleção agrupada inválida.' using errcode='22023'; end if;
  source_count := jsonb_array_length(p_group->'credits');
  receipt_count := jsonb_array_length(p_group->'receipts');
  if source_count not between 1 and 20 or receipt_count not between 1 and 20
    or (source_count=1)=(receipt_count=1)
    or not exists(select 1 from jsonb_array_elements(p_group->'credits') c where c->>'sourceKey'=p_source_key)
    or (select count(distinct c->>'sourceKey') from jsonb_array_elements(p_group->'credits') c)<>source_count
    or (select count(distinct (r->>'id')::uuid) from jsonb_array_elements(p_group->'receipts') r)<>receipt_count
  then raise exception 'Selecione um crédito para vários recebimentos ou vários créditos para um recebimento.' using errcode='22023'; end if;

  for selected in select value from jsonb_array_elements(p_group->'credits') order by value->>'sourceKey' loop
    select * into entry from public.import_rows r where r.user_id=p_user_id
      and r.mapped_data->>'source'='pluggy' and r.mapped_data->>'source_key'=selected->>'sourceKey' for update;
    if not found or entry.updated_at is distinct from (selected->>'expectedUpdatedAt')::timestamptz then
      raise exception 'Uma origem do grupo foi alterada.' using errcode='40001';
    end if;
    if entry.target_entity_id is not null or entry.mapped_data->>'state' in ('reconciled','invoice_payment','own_transfer')
      or entry.mapped_data ? 'receipt_group' then
      raise exception 'Uma origem do grupo já foi conciliada.' using errcode='23505';
    end if;
    original := entry.mapped_data->'latest_raw';
    if entry.mapped_data->>'account_type' is distinct from 'BANK' or original->>'type' is distinct from 'CREDIT'
      or original->>'status' is distinct from 'POSTED' or original->>'currencyCode' is distinct from 'BRL'
      or upper(btrim(original->>'operationType')) in ('PAGAMENTO_FATURA','ESTORNO','CASHBACK')
    then raise exception 'O grupo exige créditos bancários liquidados em BRL.' using errcode='42501'; end if;
    source_date := left(original->>'date',10)::date;
    cents := round((original->>'amount')::numeric * 100);
    if source_date is null or cents is null or cents <= 0 or source_date is distinct from (selected->>'sourceDate')::date
      or cents is distinct from (selected->>'amountCents')::numeric then
      raise exception 'Valor ou data do crédito mudou.' using errcode='40001';
    end if;
    source_ids := array_append(source_ids,entry.id);
    source_total := source_total + cents;
  end loop;

  for selected in select value from jsonb_array_elements(p_group->'receipts') order by (value->>'id')::uuid loop
    select * into receipt from public.income_sources i where i.id=(selected->>'id')::uuid and i.user_id=p_user_id
      and i.archived_at is null and i.status='received' for update;
    if not found then raise exception 'Recebimento indisponível.' using errcode='42501'; end if;
    recorded_date := coalesce(receipt.received_date,(receipt.received_at at time zone 'UTC')::date);
    cents := round(receipt.amount * 100);
    if receipt.updated_at is distinct from (selected->>'expectedUpdatedAt')::timestamptz or recorded_date is null
      or recorded_date is distinct from (selected->>'recordedDate')::date or cents is null or cents <= 0
      or cents is distinct from (selected->>'amountCents')::numeric then
      raise exception 'Um recebimento do grupo foi alterado.' using errcode='40001';
    end if;
    receipt_ids := array_append(receipt_ids,receipt.id);
    receipt_total := receipt_total + cents;
  end loop;
  if source_total <> receipt_total then
    raise exception 'Valores de créditos e recebimentos devem coincidir em centavos.' using errcode='22023';
  end if;

  group_info := jsonb_build_object('id',group_id,'sourceKeys',
    (select jsonb_agg(c->>'sourceKey' order by c->>'sourceKey') from jsonb_array_elements(p_group->'credits') c),
    'receiptIds',to_jsonb(receipt_ids),'totalCents',source_total,'reason',reason);
  update public.import_rows r set status='skipped',target_entity_type='income_sources',target_entity_id=receipt_ids[1],
    mapped_data=r.mapped_data||jsonb_build_object('state','reconciled','reviewed',true,'linked_raw',r.mapped_data->'latest_raw','receipt_group',group_info)
  where r.user_id=p_user_id and r.id=any(source_ids);
  outcome := group_info||jsonb_build_object('state','reconciled','target','income_sources','financialWrites',0,'reimbursementDeduction',0);
  insert into public.audit_logs(user_id,module,record_id,action,new_value,metadata)
  values(p_user_id,'imports',group_id,'reconcile_receipt_group',outcome,
    jsonb_build_object('sourceKey',p_source_key,'credits',p_group->'credits','receipts',p_group->'receipts'));
  return outcome;
end $$;
revoke all on function public.mcp_link_import_receipt_group_v1(uuid,text,jsonb) from public,anon,authenticated,service_role;

create or replace function public.mcp_confirm_pluggy_financial_reviews(p_user_id uuid,p_request_id uuid,p_signature text)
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
    where coalesce(v->>'source','') not in ('pluggy_invoice','pluggy_receipt','pluggy_receipt_group') or nullif(v->>'sourceKey','') is null
  ) then raise exception 'Itens inválidos.' using errcode='22023'; end if;

  perform pg_advisory_xact_lock(hashtextextended('pluggy:'||p_user_id::text,0));
  for item in select value from jsonb_array_elements(proposal.arguments->'items') loop
    begin
      if item->>'source'='pluggy_invoice' then
        outcome := public.mcp_apply_pluggy_invoice_v1(p_user_id,item->>'sourceKey',item->>'expectedUpdatedAt',item->'invoice');
      elsif item->>'source'='pluggy_receipt_group' then
        outcome := public.mcp_link_import_receipt_group_v1(p_user_id,item->>'sourceKey',item->'receiptGroup');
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

commit;
