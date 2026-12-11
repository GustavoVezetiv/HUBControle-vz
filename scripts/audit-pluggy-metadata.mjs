// Read-only coverage report. Raw payloads and credentials are never printed or saved.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript");
require("@next/env").loadEnvConfig(process.cwd(), true, { info() {}, error() {} });
const modules = new Map();
function load(file) {
  const absolute = resolve(file);
  if (modules.has(absolute)) return modules.get(absolute);
  const holder = { exports: {} };
  modules.set(absolute, holder.exports);
  const { outputText } = ts.transpileModule(readFileSync(absolute, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const scoped = name => name === "server-only" ? {} :
    name.startsWith(".") ? load(resolve(dirname(absolute), name + ".ts")) :
    name.startsWith("@/") ? load(resolve("src", name.slice(2) + ".ts")) : require(name);
  vm.runInThisContext(`(function(require,module,exports){${outputText}\n})`, { filename: absolute })(scoped, holder, holder.exports);
  return holder.exports;
}
const { pluggyConfig } = load("src/features/pluggy/config.ts");
const { configuredPluggyReader } = load("src/features/pluggy/client.ts");
const { accumulatedPluggyBackups } = load("src/features/pluggy/backup.ts");
const { bankEvidence, hasBankEvidence, recoverBankEvidence } = load("src/features/pluggy/bank-metadata.ts");
const config = pluggyConfig();
const mode = process.argv[2] ?? "local";
if (!["local", "remote", "api"].includes(mode)) throw new Error("Use local, remote ou api.");
if (mode === "remote") process.env.IMPORT_BACKUP_STORAGE = "supabase";
const bankList = config.items.filter(bank => bank.valid);
const empty = { transactions: [] };
const backups = mode === "api" ? new Map() : await accumulatedPluggyBackups(config.ownerId, bankList.map(bank => bank.itemId), false);
const results = [];
for (const bank of bankList) {
  try {
    const backup = backups.get(bank.itemId);
    const snapshot = mode === "api" ? await configuredPluggyReader({
      ...config, institution: bank.id, itemId: bank.itemId,
    }).sync({ start: "2026-11-01", end: "2026-11-30" }) : backup?.snapshot ?? empty;
    const bankIds = new Set(snapshot.accounts?.filter(account => account.type === "BANK").map(account => account.id));
    const rows = snapshot.transactions.map(raw => {
      const evidence = recoverBankEvidence(raw, backup?.historicalEvidence.get(`${raw.accountId}:${raw.id}`));
      return { raw, ...bankEvidence(evidence.raw, evidence.recovered) };
    });
    const checking = rows.filter(({ raw }) => bankIds.has(raw.accountId));
    const count = (items, predicate) => items.filter(predicate).length;
    results.push({
      bank: bank.id, period: snapshot.period ?? null, complete: snapshot.complete ?? false, movements: rows.length, checking: checking.length,
      paymentCoverage: Object.fromEntries(["absent", "empty", "payment_only", "one_party", "both_parties"].map(status =>
        [status, count(checking, ({ metadata }) => metadata.paymentCoverage === status)])),
      payerNamed: count(checking, ({ metadata }) => metadata.payer?.name),
      receiverNamed: count(checking, ({ metadata }) => metadata.receiver?.name),
      documents: count(checking, ({ metadata }) => metadata.payer?.documentMasked || metadata.receiver?.documentMasked),
      routed: count(checking, ({ metadata }) => metadata.payer?.routingNumber || metadata.payer?.routingNumberISPB || metadata.receiver?.routingNumber || metadata.receiver?.routingNumberISPB),
      referenceNumber: count(checking, ({ metadata }) => metadata.referenceNumber),
      originalDescription: count(rows, ({ metadata }) => metadata.originalDescription),
      newlyVisible: count(rows, ({ metadata }) => hasBankEvidence(metadata)),
      recovered: count(rows, ({ metadata }) => metadata.recovered),
      cases: checking.filter(({ raw }) => bank.id === "nubank" && raw.type === "CREDIT" && String(raw.date).slice(0, 10) === "2026-11-03" &&
        [112763, 4331].includes(Math.round(raw.amount * 100))).map(({ raw, metadata }) => ({
          amount: raw.amount, payer: Boolean(metadata.payer), receiverName: Boolean(metadata.receiver?.name),
          receiverDocument: metadata.receiver?.documentType ?? null, originalDescription: Boolean(metadata.originalDescription),
          method: metadata.paymentMethod, operation: metadata.operationType, reference: Boolean(metadata.referenceNumber), recovered: metadata.recovered,
        })),
    });
  } catch (error) {
    results.push({ bank: bank.id, error: error?.code ?? "leitura_indisponivel" });
    process.exitCode = 1;
  }
}
console.log(JSON.stringify({ mode, results }, null, 2));
