/** The inline style sheet of the HTML report: dark text on a light page, responsive, with print rules. No imports, no fonts, no URLs. */

export const CSS = `
:root{--fg:#1d2733;--muted:#56657a;--line:#d9e0e8;--bg:#f4f6f9;--card:#fff;--pass:#1a7f4b;--warn:#a86a00;--fail:#c53030;--limit:#4a55b8;--info:#2b6cb0}
*{box-sizing:border-box}
html{scroll-padding-top:56px}
body{margin:0;font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:var(--fg);background:var(--bg)}
header.top{background:#0f2237;color:#fff;padding:20px 28px}
header.top h1{margin:0;font-size:22px;line-height:1.3}
header.top p{margin:4px 0 0;color:#b4c4d6;font-size:14px}
nav.toc{position:sticky;top:0;z-index:5;background:#fff;border-bottom:1px solid var(--line);padding:8px 28px;display:flex;flex-wrap:wrap;gap:4px 18px}
nav.toc a{color:var(--info);text-decoration:none;font-weight:600;font-size:14px;padding:2px 0}
nav.toc a:hover,nav.toc a:focus{text-decoration:underline}
main{max-width:1100px;margin:0 auto;padding:20px 20px 60px}
section{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:6px 26px 18px;margin:18px 0}
section section{border:0;border-top:1px solid var(--line);border-radius:0;padding:4px 0 6px;margin:18px 0 0}
h2{font-size:19px;margin:18px 0 8px}
h3{font-size:16px;margin:16px 0 6px}
h4{font-size:15px;margin:12px 0 4px}
p{margin:6px 0}
.verdict{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 14px;border-radius:10px;padding:14px 22px;margin:18px 0 0;border:2px solid var(--c);background:var(--bg-c);color:var(--fg)}
.verdict .label{font-size:21px;font-weight:800;color:var(--c)}
.verdict .reason{font-size:16px}
.verdict.pass{--c:var(--pass);--bg-c:#e8f5ee}
.verdict.warn{--c:var(--warn);--bg-c:#fdf3dc}
.verdict.fail{--c:var(--fail);--bg-c:#fdeaea}
.verdict.limit{--c:var(--limit);--bg-c:#eceefb}
table{border-collapse:collapse;margin:8px 0 6px;font-size:14px;width:100%}
th,td{border:1px solid var(--line);padding:5px 9px;vertical-align:top;text-align:left}
th{background:#eef2f6;font-weight:600}
tbody tr:nth-child(even) td{background:#fafbfc}
th.r,td.r{text-align:right;font-variant-numeric:tabular-nums}
th.c,td.c{text-align:center}
.table-wrap{overflow-x:auto}
table.facts th{width:150px;background:#f6f8fa}
code{font-family:ui-monospace,Consolas,Menlo,monospace;font-size:13px;background:#eef2f6;padding:1px 5px;border-radius:4px;overflow-wrap:anywhere;word-break:break-word}
pre{font-family:ui-monospace,Consolas,Menlo,monospace;font-size:13px;background:#0f2237;color:#e1eaf3;padding:12px 16px;border-radius:8px;overflow:auto;white-space:pre-wrap;word-break:break-word}
pre code{background:none;padding:0;font-size:inherit;color:inherit}
ul,ol{padding-left:22px;margin:6px 0}
li{margin:3px 0}
.good{color:var(--pass)}.warn{color:var(--warn)}.bad{color:var(--fail)}.dim{color:var(--muted)}
td.good,td.warn,td.bad{font-weight:600}
.note{color:var(--muted);font-size:13.5px;margin:4px 0 10px}
ul.findings{list-style:none;padding-left:0}
ul.findings>li{padding:8px 12px;border-left:4px solid var(--line);margin:8px 0;background:#fafbfc;border-radius:0 6px 6px 0}
ul.findings>li.sev-good{border-left-color:var(--pass)}
ul.findings>li.sev-info{border-left-color:var(--info)}
ul.findings>li.sev-warn{border-left-color:var(--warn)}
ul.findings>li.sev-bad{border-left-color:var(--fail)}
.glyph{display:inline-block;width:1.4em;font-weight:700}
.sev-good .glyph{color:var(--pass)}.sev-info .glyph{color:var(--info)}.sev-warn .glyph{color:var(--warn)}.sev-bad .glyph{color:var(--fail)}
.detail{margin:2px 0 0 1.4em;font-size:14px;color:#33414f}
.problem{border:1px solid var(--line);border-left:4px solid var(--fail);border-radius:0 6px 6px 0;padding:6px 12px;margin:10px 0}
.problem.warn{border-left-color:var(--warn)}.problem.dim{border-left-color:var(--muted)}
.problem h4{margin:2px 0}
.problem .count{font-weight:400;color:var(--muted);font-size:13.5px}
.charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,460px),1fr));gap:14px;margin:10px 0}
figure.chart{margin:0;border:1px solid var(--line);border-radius:8px;padding:8px 10px;background:#fff}
figure.chart figcaption{font-size:13.5px;font-weight:600;color:var(--muted);margin:2px 0 4px}
figure.chart svg{display:block;max-width:100%;height:auto}
.bar{display:inline-block;height:12px;border-radius:2px;background:var(--info);vertical-align:middle}
footer{max-width:1100px;margin:0 auto;padding:0 20px 30px;color:var(--muted);font-size:13px}
@media (max-width:640px){header.top,nav.toc{padding-left:14px;padding-right:14px}main{padding:12px 8px 40px}section{padding:4px 14px 14px}table.facts th{width:96px}}
@media print{
html{scroll-padding-top:0}
body{background:#fff;font-size:12px}
header.top{background:#fff;color:#000;padding:0 0 8px;border-bottom:2px solid #000}
header.top p{color:#333}
nav.toc{display:none}
main{max-width:none;padding:0}
section{border:0;padding:0 0 4px;margin:12px 0;break-inside:auto}
.verdict{break-inside:avoid;-webkit-print-color-adjust:exact;print-color-adjust:exact}
table,figure.chart,.problem,ul.findings>li{break-inside:avoid}
h2,h3,h4{break-after:avoid}
pre{background:#fff;color:#000;border:1px solid #999}
a{color:inherit;text-decoration:none}
}
`;
