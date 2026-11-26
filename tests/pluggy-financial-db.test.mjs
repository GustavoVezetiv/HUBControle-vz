// Explicit local integration test. This runner accepts only an isolated fixture container.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { before, test } from "node:test";

const container = process.env.PLUGGY_FINANCIAL_TEST_CONTAINER;
const enabled = Boolean(container && /^hubvz-pluggy-test-[a-z0-9-]+$/.test(container));
const database = `hubvz_pluggy_${process.pid}_${Date.now()}`;
const migration = "20261126024655_mcp_pluggy_financial_reviews.sql";
const uuid = (n) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const owner = uuid(1);
const other = uuid(2);
const cardId = uuid(3);
const foreignCardId = uuid(4);
const existingInvoiceId = uuid(5);
const personId = uuid(6);
const reimbursementId = uuid(7);
const receiptId = uuid(8);
const transactionId = uuid(9);
const itemId = uuid(10);
const accountId = uuid(11);
const signature = "a".repeat(64);

function fixture(command, args, input) {
  return spawnSync("docker", ["exec", "-i", container, command, ...args], { input, encoding: "utf8", windowsHide: true });
}

function sql(query, succeeds = true) {
  const result = fixture("psql", ["-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", database], query);
  if (succeeds) assert.equal(result.status, 0, result.stderr);
  else assert.notEqual(result.status, 0, "a forbidden query unexpectedly succeeded");
  return result.stdout.trim();
}

const quote = (value) => `'${JSON.stringify(value).replace(/'/g, "''")}'::jsonb`;
const asUser = (query) => `set role authenticated; set request.jwt.claim.sub = '${owner}'; ${query}`;
const movementKey = (n) => `pluggy:${itemId}:${accountId}:${uuid(n)}`;
const statementKey = (n) => `pluggy:${itemId}:${accountId}:bill:${uuid(n)}`;

function apply(name) {
  sql(readFileSync(new URL(`../supabase/migrations/${name}`, import.meta.url), "utf8"));
}

function prepare(items, expiresIn = "10 minutes", user = owner) {
  return sql(`insert into public.mcp_action_requests(user_id,tool_name,arguments,intent_signature,created_at,expires_at)
    values('${user}','hub_prepare_import_reviews',${quote({ items })},'${signature}',
      case when '${expiresIn}'='-1 minute' then now()-interval '5 minutes' else now() end,now()+interval '${expiresIn}') returning id;`);
}

function confirm(id, { user = owner, sign = signature, role = "service_role", succeeds = true } = {}) {
  return sql(`set role ${role}; select public.mcp_confirm_pluggy_financial_reviews('${user}','${id}','${sign}');`, succeeds);
}

const version = (table, id) => sql(`select updated_at from public.${table} where user_id='${owner}' and id='${id}';`);
const originVersion = (key) => sql(`select updated_at from public.import_rows where user_id='${owner}' and mapped_data->>'source_key'='${key}';`);
const externalPreservation = () => sql(`select md5(jsonb_build_array(
  (select jsonb_agg(to_jsonb(r) order by id) from public.reimbursements r),
  (select jsonb_agg(to_jsonb(i) order by id) from public.income_sources i),
  (select jsonb_agg(to_jsonb(t) order by id) from public.credit_card_transactions t),
  (select jsonb_agg(to_jsonb(a) order by id) from public.accounts_payable a))::text);`);

function invoiceItem({ bill = 101, month = "2026-10", target = existingInvoiceId, total = 10000, paid = 4000, digest = "b", payments, invoiceFields = {} } = {}) {
  const sourceKey = statementKey(bill);
  const fingerprint = digest.repeat(64);
  return {
    source: "pluggy_invoice", sourceKey, expectedUpdatedAt: fingerprint,
    invoice: {
      cardId, cardVersion: version("credit_cards", cardId), referenceMonth: `${month}-01`,
      targetId: target, targetVersion: target ? version("credit_card_invoices", target) : null,
      statement: {
        sourceKey, fingerprint, capturedAt: `2026-11-${digest === "b" ? "20" : "21"}T12:00:00Z`,
        dueDate: `${month}-10`, closingDate: `${month}-03`, totalCents: total, paidCents: paid,
        previousBalanceCents: 1100, priorOutstandingCents: 1000, financedBalanceCents: 500,
        purchasesCents: 8500, interestCents: 300, iofCents: 100, feeCents: 50,
        payments: payments ?? [{ id: uuid(bill + 100), date: `${month}-09`, amountCents: paid }],
      },
      ...invoiceFields,
    },
  };
}

function movement(n, date, amount = 70, status = "POSTED") {
  return {
    sourceKey: movementKey(n), institution: "xp", itemId, accountId, accountType: "BANK", fetchedAt: "2026-11-20T12:00:00Z",
    raw: { id: uuid(n), accountId, description: "Crédito sintético", amount, date: `${date}T12:00:00Z`, status, type: "CREDIT", currencyCode: "BRL" },
    categoryId: null, ownership: null, ruleIds: [],
  };
}

function receiptItem(n, receipt = {}) {
  const sourceKey = movementKey(n);
  return {
    source: "pluggy_receipt", sourceKey, expectedUpdatedAt: originVersion(sourceKey),
    receipt: {
      id: receiptId, version: version("income_sources", receiptId), sourceDate: "2026-11-04", recordedDate: "2026-10-25", amountCents: 7000,
      reason: "Conferido no comprovante sintético de teste", ...receipt,
    },
  };
}

before(() => {
  if (!enabled) return;
  const created = fixture("createdb", ["-U", "postgres", database]);
  assert.equal(created.status, 0, created.stderr);
  sql(`do $$ begin
    if not exists (select from pg_roles where rolname='anon') then create role anon nologin; end if;
    if not exists (select from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
    if not exists (select from pg_roles where rolname='service_role') then create role service_role nologin bypassrls; end if;
    if not exists (select from pg_roles where rolname='hubvz_pluggy_fixture_owner') then create role hubvz_pluggy_fixture_owner nologin bypassrls; end if;
  end $$;
  create schema auth;
  create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}');
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
  grant usage on schema auth to authenticated,anon,service_role;
  grant execute on function auth.uid() to authenticated,anon,service_role;`);
  for (const name of [
    "202605160001_initial_auth_schema_rls.sql",
    "202605200001_extend_foundation_crud_fields.sql",
    "202605200002_extend_cards_invoices_reimbursements.sql",
    "202605290002_add_accounts_payable_recurrence_fields.sql",
    "202605300001_link_accounts_to_installments.sql",
    "202605300002_recurring_reimbursements_and_account_card_payment.sql",
    "202606010001_recurring_credit_card_transactions.sql",
    "202606080002_soft_archive_core_modules.sql",
    "202606090001_fix_import_preview_persistence.sql",
    "202606170001_add_audit_logs.sql",
    "202607020001_linked_payment_entries.sql",
    "202609100001_accounts_payable_late_interest.sql",
    "202610110001_mcp_official_production.sql",
    "202610120005_mcp_complete_modules_production.sql",
    "20261022201515_organizze_confirm_import.sql",
    "20261022212106_organizze_reconciliation.sql",
    "20261023145056_pluggy_inbox_reconciliation.sql",
    "20261121145945_mcp_confirm_import_reviews.sql",
    "20261121160728_pluggy_merchant_memory.sql",
    migration,
  ]) apply(name);
  sql(`grant select,insert,update,delete on all tables in schema public to authenticated;
  grant usage,create on schema public to hubvz_pluggy_fixture_owner;
  grant select,insert,update on all tables in schema public to hubvz_pluggy_fixture_owner;
  alter table public.credit_card_invoices owner to hubvz_pluggy_fixture_owner;
  alter function public.guard_pluggy_invoice_statement() owner to hubvz_pluggy_fixture_owner;
  alter function public.guard_pluggy_invoice_payment_account() owner to hubvz_pluggy_fixture_owner;
  alter function public.mcp_apply_pluggy_invoice_v1(uuid,text,text,jsonb) owner to hubvz_pluggy_fixture_owner;
  alter function public.mcp_link_import_receipt_v1(uuid,text,timestamptz,jsonb) owner to hubvz_pluggy_fixture_owner;
  alter function public.mcp_confirm_pluggy_financial_reviews(uuid,uuid,text) owner to hubvz_pluggy_fixture_owner;
  alter function public.mcp_recalculate_invoice_totals_v1(uuid,uuid,boolean) owner to hubvz_pluggy_fixture_owner;
  insert into auth.users(id) values('${owner}'),('${other}');
  insert into public.credit_cards(id,user_id,name,issuer,closing_day,due_day) values
    ('${cardId}','${owner}','Cartão sintético','XP',3,10),('${foreignCardId}','${other}','Cartão alheio','XP',3,10);
  insert into public.credit_card_invoices(id,user_id,credit_card_id,reference_month,closing_date,due_date,status,total_amount,paid_amount)
    values('${existingInvoiceId}','${owner}','${cardId}','2026-10-01','2026-10-03','2026-10-10','open',80,0);
  insert into public.people(id,user_id,name) values('${personId}','${owner}','Pessoa sintética');
  insert into public.credit_card_transactions(id,user_id,credit_card_id,invoice_id,person_id,description,amount,transaction_date,is_reimbursable)
    values('${transactionId}','${owner}','${cardId}','${existingInvoiceId}','${personId}','Compra já vinculada',70,'2026-10-01',true);
  insert into public.reimbursements(id,user_id,person_id,credit_card_invoice_id,credit_card_transaction_id,expected_amount,received_amount,received_date,status)
    values('${reimbursementId}','${owner}','${personId}','${existingInvoiceId}','${transactionId}',70,70,'2026-10-25','received');
  insert into public.income_sources(id,user_id,person_id,name,amount,status,expected_date,received_date,source_type,inflow_kind,linked_reimbursement_id,linked_module,linked_record_id,is_generated)
    values('${receiptId}','${owner}','${personId}','Recebimento existente',70,'received','2026-10-25','2026-10-25','reimbursement_received','reimbursement','${reimbursementId}','reimbursements','${reimbursementId}',true);
  update public.reimbursements set income_source_id='${receiptId}' where id='${reimbursementId}';
  insert into public.accounts_payable(user_id,title,amount,due_date) values('${owner}','Conta oficial preservada',11,'2026-10-10');`);
  sql(asUser(`select public.stage_pluggy_rows(${quote([movement(301,"2026-11-04"),movement(302,"2026-11-04"),movement(303,"2026-11-04",70,"PENDING"),movement(304,"2026-11-04",71)])});`));
});

test("invoice confirmation updates the chosen canonical cycle, creates another once, and preserves existing links", { skip: !enabled }, () => {
  assert.equal(sql(`select concat_ws('|',rolsuper,pg_has_role(rolname,'service_role','MEMBER')) from pg_roles where rolname='hubvz_pluggy_fixture_owner';`), "f|f");
  const before = externalPreservation();
  const october = invoiceItem();
  const november = invoiceItem({ bill: 102, month: "2026-11", target: null, total: 20000, paid: 9000 });
  const proposal = prepare([october, november]);
  assert.equal(sql(`select count(*) from public.credit_card_invoices where user_id='${owner}';`), "1");
  confirm(proposal, { role: "authenticated", succeeds: false });
  confirm(proposal, { role: "anon", succeeds: false });
  confirm(proposal, { user: other, succeeds: false });
  confirm(proposal, { sign: "f".repeat(64), succeeds: false });
  confirm(prepare([october], "-1 minute"), { succeeds: false });
  const result = confirm(proposal);
  const items = JSON.parse(result).items;
  assert.deepEqual(items.map((item) => item.ok), [true, true], result);
  const novemberId = sql(`select id from public.credit_card_invoices where user_id='${owner}' and reference_month='2026-11-01';`);
  assert.match(novemberId, /^[a-f0-9-]{36}$/);
  assert.equal(sql(`select concat_ws('|',total_amount,paid_amount,status,due_date) from public.credit_card_invoices where id='${existingInvoiceId}';`), "100.00|40.00|partial|2026-10-10");
  assert.equal(sql(`select concat_ws('|',total_amount,paid_amount,status,due_date) from public.credit_card_invoices where id='${novemberId}';`), "200.00|90.00|partial|2026-11-10");
  const registered = JSON.parse(sql(`select pluggy_statement from public.credit_card_invoices where id='${existingInvoiceId}';`));
  for (const field of ["previousBalanceCents", "financedBalanceCents", "interestCents", "iofCents", "feeCents", "payments"]) {
    assert.deepEqual(registered[field], october.invoice.statement[field]);
  }
  const auditCount = sql(`select count(*) from public.audit_logs;`);
  assert.ok(Number(auditCount) >= 2);
  assert.equal(confirm(proposal), result);
  assert.equal(sql(`select count(*) from public.audit_logs;`), auditCount);
  assert.equal(sql(`select count(*) from public.credit_card_invoices where user_id='${owner}';`), "2");
  assert.equal(externalPreservation(), before);

  const corrected = invoiceItem({ paid: 6000, digest: "c" });
  const stale = prepare([{ ...corrected, invoice: { ...corrected.invoice, targetVersion: october.invoice.targetVersion } }]);
  const staleResult = JSON.parse(confirm(stale)).items[0];
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.code, "40001");
  const replay = invoiceItem();
  const replayVersion = version("credit_card_invoices", existingInvoiceId);
  assert.equal(JSON.parse(confirm(prepare([replay]))).items[0].ok, true);
  assert.equal(version("credit_card_invoices", existingInvoiceId), replayVersion);

  assert.equal(JSON.parse(confirm(prepare([corrected]))).items[0].ok, true);
  assert.equal(sql(`select paid_amount from public.credit_card_invoices where id='${existingInvoiceId}';`), "60.00");
  assert.equal(externalPreservation(), before);

  sql(`set role service_role; select public.mcp_recalculate_invoice_totals_v1('${owner}','${existingInvoiceId}',false);`);
  assert.equal(sql(`select concat_ws('|',total_amount,paid_amount,reimbursable_amount) from public.credit_card_invoices where id='${existingInvoiceId}';`), "100.00|60.00|70.00");
  sql(asUser(`update public.credit_card_invoices set paid_amount=61 where id='${existingInvoiceId}';`), false);
  sql(asUser(`insert into public.accounts_payable(user_id,title,amount,due_date,source_type,credit_card_invoice_id)
    values('${owner}','Pagamento duplicado',60,'2026-10-10','invoice_payment','${existingInvoiceId}');`), false);
  assert.equal(externalPreservation(), before);
});

test("invoice confirmation rejects duplicate cycles, protected invoices and stale card versions", { skip: !enabled }, () => {
  const protectedId = uuid(50);
  sql(`insert into public.credit_card_invoices(id,user_id,credit_card_id,reference_month,closing_date,due_date,status,total_amount,paid_amount)
    values('${protectedId}','${owner}','${cardId}','2026-12-01','2026-12-03','2026-12-10','paid',250,250);`);
  const unchanged = sql(`select md5(jsonb_agg(to_jsonb(i) order by id)::text) from public.credit_card_invoices i;`);
  const items = [
    invoiceItem({ bill: 103, month: "2026-11", target: null }),
    invoiceItem({ bill: 104, month: "2026-12", target: protectedId }),
    invoiceItem({ bill: 105, month: "2027-01", target: null, invoiceFields: { cardVersion: "2020-01-01T00:00:00Z" } }),
    invoiceItem({ bill: 106, month: "2027-02", target: null, invoiceFields: { cardId: foreignCardId } }),
    invoiceItem({ bill: 107, month: "2027-03", target: null, payments: [{ id: uuid(201), date: "2027-03-09", amountCents: 4000 }] }),
  ];
  const result = confirm(prepare(items));
  const outcomes = JSON.parse(result).items;
  assert.deepEqual(outcomes.map((item) => item.ok), [false, false, false, false, false], result);
  assert.equal(outcomes[4].code, "23505");
  assert.equal(sql(`select md5(jsonb_agg(to_jsonb(i) order by id)::text) from public.credit_card_invoices i;`), unchanged);
});

test("receipt date confirmation audits both dates, links once and never books another abatement", { skip: !enabled }, () => {
  const before = externalPreservation();
  const valid = receiptItem(301);
  const pending = receiptItem(303);
  const otherAmount = receiptItem(304);
  const stale = receiptItem(302, { version: "2022-01-01T00:00:00Z" });
  const proposal = prepare([pending, otherAmount, stale, valid]);
  const result = confirm(proposal);
  const outcomes = JSON.parse(result).items;
  assert.deepEqual(outcomes.map((outcome) => outcome.ok), [false, false, false, true], result);
  assert.equal(outcomes[2].code, "40001");
  assert.equal(outcomes[3].result.sourceDate, "2026-11-04");
  assert.equal(outcomes[3].result.recordedDate, "2026-10-25");
  assert.equal(outcomes[3].result.amountCents, 7000);
  assert.equal(outcomes[3].result.financialWrites, 0);
  assert.equal(outcomes[3].result.reimbursementDeduction, 0);
  assert.equal(sql(`select concat_ws('|',status,target_entity_type,target_entity_id) from public.import_rows where mapped_data->>'source_key'='${valid.sourceKey}';`), `skipped|income_sources|${receiptId}`);
  assert.equal(sql(`select count(*) from public.audit_logs where action='reconcile_receipt_date_discrepancy';`), "1");
  assert.equal(confirm(proposal), result);
  assert.equal(JSON.parse(confirm(prepare([receiptItem(302)]))).items[0].ok, false);
  assert.equal(sql(`select count(*) from public.audit_logs where action='reconcile_receipt_date_discrepancy';`), "1");
  assert.equal(externalPreservation(), before);
});

test("statement without a closing date uses the closing month of the card calendar", { skip: !enabled }, () => {
  const differentCard = uuid(51);
  sql(`insert into public.credit_cards(id,user_id,name,issuer,closing_day,due_day)
    values('${differentCard}','${owner}','Outro calendário sintético','XP',27,10);`);
  const operation = invoiceItem({ bill: 108, month: "2026-06", target: null });
  const { invoice } = operation;
  const accepted = { ...operation, invoice: { ...invoice, cardId: differentCard, cardVersion: version("credit_cards", differentCard),
    referenceMonth: "2026-05-01", statement: { ...invoice.statement, closingDate: null } } };
  const wrongPeriod = { ...accepted, invoice: { ...accepted.invoice, referenceMonth: "2026-06-01" } };
  const result = confirm(prepare([wrongPeriod, accepted]));
  assert.deepEqual(JSON.parse(result).items.map((item) => item.ok), [false, true], result);
  assert.equal(sql(`select concat_ws('|',reference_month,due_date) from public.credit_card_invoices where credit_card_id='${differentCard}';`), "2026-05-01|2026-06-10");
});
