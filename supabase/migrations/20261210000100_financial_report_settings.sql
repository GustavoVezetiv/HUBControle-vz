begin;
-- Reuse the existing owner-isolated settings store used by merchant associations.
create unique index if not exists import_batches_report_key on public.import_batches
  (user_id,(mapping_config->>'kind'),(mapping_config->>'key'))
  where mapping_config->>'source'='hub_reports';
create or replace function public.save_report_setting(p_change jsonb)
returns uuid language plpgsql security invoker set search_path='' as $$
declare
  u uuid:=auth.uid(); v jsonb:=p_change->'value'; k text:=v->>'kind'; identity_key text;
  existing public.import_batches%rowtype; item_id uuid; person uuid; cat uuid;
begin
  if u is null then raise exception 'Autenticação obrigatória.' using errcode='42501'; end if;
  if jsonb_typeof(v) is distinct from 'object' or octet_length(v::text)>14000 or
    k is null or k not in ('card_identity','annotation') then raise exception 'Cadastro inválido.'; end if;
  if k='card_identity' then
    if v->>'lastFour' is null or v->>'lastFour' !~ '^[0-9]{4}$'
      or coalesce(v->>'institution','') not in ('nubank','xp','sicredi','caixa','mercado_pago')
      or coalesce(v->>'modality','') not in ('credit_physical','credit_digital','credit_additional','debit_digital','debit_physical')
      or coalesce(v->>'ownership','') not in ('personal','third_party','family','shared')
      or jsonb_typeof(v->'active') is distinct from 'boolean'
      or coalesce(length(v->>'personName'),0) not between 1 and 150
      or exists(select 1 from jsonb_object_keys(v) key where key not in ('kind','key','institution','lastFour','personId','personName','modality','ownership','active'))
    then raise exception 'Identificação de cartão inválida.'; end if;
    person:=nullif(v->>'personId','')::uuid;
    if person is null or not exists(select 1 from public.people where id=person and user_id=u) then
      raise exception 'Escolha uma pessoa cadastrada.' using errcode='42501'; end if;
    identity_key:=(v->>'institution')||':'||(v->>'lastFour');
  else
    identity_key:=v->>'key';
    if identity_key is null or length(identity_key)>300 or
      jsonb_typeof(v->'tags') is distinct from 'array' or jsonb_array_length(v->'tags')>50
      or exists(select 1 from jsonb_array_elements(v->'tags') t where jsonb_typeof(t)<>'string' or length(t#>>'{}')>80)
      or exists(select 1 from jsonb_object_keys(v) key where key not in ('kind','key','tags','categoryId','personId','ownership'))
    then raise exception 'Anotação inválida.'; end if;
    if not exists(
      select 1 from public.credit_card_transactions where user_id=u and identity_key='credit_card_transactions:'||id::text
      union all select 1 from public.accounts_payable where user_id=u and identity_key='accounts_payable:'||id::text
      union all select 1 from public.income_sources where user_id=u and identity_key='income_sources:'||id::text
      union all select 1 from public.reimbursements where user_id=u and identity_key='reimbursements:'||id::text
      union all select 1 from public.credit_card_invoices where user_id=u and identity_key='credit_card_invoices:'||id::text
      union all select 1 from public.planned_purchases where user_id=u and identity_key='planned_purchases:'||id::text
      union all select 1 from public.subscriptions where user_id=u and identity_key='subscriptions:'||id::text
      union all select 1 from public.installments where user_id=u and identity_key='installments:'||id::text
    ) then raise exception 'Registro indisponível.' using errcode='42501'; end if;
    person:=nullif(v->>'personId','')::uuid; cat:=nullif(v->>'categoryId','')::uuid;
    if person is not null and not exists(select 1 from public.people where user_id=u and id=person) or
      cat is not null and not exists(select 1 from public.categories where user_id=u and id=cat)
      or v->>'ownership' is not null and v->>'ownership' not in ('personal','third_party','family','shared')
    then raise exception 'Classificação inválida.' using errcode='42501'; end if;
  end if;
  v:=v||jsonb_build_object('source','hub_reports','key',identity_key);
  perform pg_advisory_xact_lock(hashtextextended('report-settings:'||u::text,0));
  select * into existing from public.import_batches where user_id=u
    and mapping_config->>'source'='hub_reports' and mapping_config->>'kind'=k and mapping_config->>'key'=identity_key for update;
  if found then
    if existing.mapping_config=v then return existing.id; end if;
    if nullif(p_change->>'id','')::uuid is distinct from existing.id or
      nullif(p_change->>'expectedUpdatedAt','')::timestamptz is distinct from existing.updated_at
    then raise exception 'O cadastro mudou. Recarregue.' using errcode='40001'; end if;
    item_id:=existing.id;
    update public.import_batches set mapping_config=v,updated_at=clock_timestamp() where id=item_id and user_id=u;
  else
    if p_change->>'id' is not null then raise exception 'O cadastro não existe.'; end if;
    item_id:=gen_random_uuid();
    insert into public.import_batches(id,user_id,module,target_type,file_name,file_type,status,mapping_config)
    values(item_id,u,'categories','report_settings','Cadastros analíticos','json','parsed',v);
  end if;
  insert into public.audit_logs(user_id,module,record_id,action,old_value,new_value)
  values(u,'imports',item_id,'save_report_setting',existing.mapping_config,v);
  return item_id;
end $$;
revoke all on function public.save_report_setting(jsonb) from public,anon;
grant execute on function public.save_report_setting(jsonb) to authenticated;
commit;
