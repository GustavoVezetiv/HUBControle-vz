// Runs the actual report UI with synthetic records and an isolated in-memory API.
import { createRequire } from "node:module";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createServer } from "node:http";
const require = createRequire(import.meta.url), root = process.cwd(), folder = resolve(root, "tmp/reports-preview");
await mkdir(folder, { recursive: true });
await writeFile(resolve(folder, "entry.jsx"), 'import {createRoot} from "react-dom/client";import {ReportsPage} from "@/features/reports/reports-page";createRoot(document.getElementById("root")).render(<div className="hub-shell hub-design-v2" style={{maxWidth:1400,margin:"0 auto",padding:24}}><ReportsPage/></div>);');
await writeFile(resolve(folder, "loader.cjs"), 'const ts=require(' + JSON.stringify(require.resolve("typescript")) +
  ');module.exports=function(source){return ts.transpileModule(source,{fileName:this.resourcePath,compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2020,esModuleInterop:true}}).outputText}');
const compiler = require("next/dist/compiled/webpack/webpack"); compiler.init();
await new Promise((ok, reject) => {
  const build = compiler.webpack({
    mode: "development", devtool: false, context: root, entry: resolve(folder, "entry.jsx"), target: "web",
    output: { path: folder, filename: "bundle.js", chunkFilename: "[id].js" },
    resolve: { extensions: [".tsx", ".ts", ".js", ".mjs"], alias: { "@": resolve(root, "src") } },
    module: { rules: [{ test: /\.[jt]sx?$/, exclude: /node_modules/, use: resolve(folder, "loader.cjs") }] },
  });
  build.run((error, stats) => build.close(() => error || stats.hasErrors() ? reject(error ?? Error(stats.toString({ all: false, errors: true }))) : ok()));
});
const css = await require("postcss")([require("tailwindcss")(resolve(root, "tailwind.config.ts"))])
  .process(await readFile(resolve(root, "src/app/globals.css"), "utf8"), { from: resolve(root, "src/app/globals.css") });
await writeFile(resolve(folder, "styles.css"), css.css + "\n" + await readFile(resolve(root, "src/app/design-system.css"), "utf8"));
if (process.argv.includes("--build-only")) process.exit(0);
const now = new Date().toISOString(), today = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Cuiaba" }).format(new Date());
const base = { amountCents: 10000, outstandingCents: 0, incomeKind: "", expense: true, cash: 0,
  stage: "realized", origin: "manual", ownership: "personal", person: "Pessoa exemplo", category: "Alimentação",
  bank: "xp", account: "Conta exemplo", card: "XP", cardLastFour: "1439", tags: ["Histórico"],
  type: "purchase", status: "posted", recurring: false, dates: { purchase: today, due: today },
  href: "#", confidence: "confirmada", evidence: "" };
const row = (id, data) => ({ ...base, key: "credit_card_transactions:" + id, id, module: "cards", merchant: "Mercado exemplo", description: "Compra exemplo", ...data });
const data = { ownerId: "fixture-owner", fetchedAt: now, warnings: ["Prévia com dados simulados."], identities: [], settings: [],
  categories: [{ id: "food", name: "Alimentação" }], people: [{ id: "person", name: "Pessoa exemplo" }],
  rows: [row("personal", {}), row("family", { ownership: "family", person: "Familiar exemplo" }),
    row("income", { module: "income", amountCents: 50000, incomeKind: "real_income", expense: false, cash: 50000 }),
    row("invoice", { module: "invoices", expense: false, cash: -10000 }),
    row("planned", { module: "planned", stage: "planned" }),
    row("pending", { module: "bank", origin: "pluggy", stage: "reference", expense: false })] };
const server = createServer(async (request, response) => {
  if (request.url === "/api/reports") {
    response.setHeader("Content-Type", "application/json"); response.end(JSON.stringify(data)); return;
  }
  const name = (request.url ?? "").slice(1);
  if (/^[\w.-]+\.(js|css)$/.test(name)) {
    try { response.setHeader("Content-Type", name.endsWith(".js") ? "text/javascript" : "text/css"); response.end(await readFile(resolve(folder, name))); }
    catch { response.writeHead(404).end(); }
    return;
  }
  response.setHeader("Content-Type", "text/html");
  response.end('<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/styles.css"><title>Prévia fictícia dos relatórios</title></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>');
});
await new Promise(ok => server.listen(3195, "127.0.0.1", ok));
console.log("Prévia com dados fictícios em http://127.0.0.1:3195");
