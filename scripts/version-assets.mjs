import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const page = new URL("../tracker.html", import.meta.url);
const before = readFileSync(page, "utf8");
const after = before.replace(/((?:href|src)="\.\/([\w.-]+\.(?:css|js)))\?v=[a-f0-9]+"/g,
  (_, link, name) => {
    const file = readFileSync(new URL(name, page));
    const version = createHash("sha256").update(file).digest("hex").slice(0, 12);
    return link + '?v=' + version + '"';
  });
if (before !== after) writeFileSync(page, after);
