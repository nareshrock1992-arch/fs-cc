// Route-access matrix helper (F-1 safety net). Builds a stand-in for a controller
// module from its source: every exported name becomes a handler that only records
// "the request reached the handler" (HTTP 200 + header x-reached). Names starting
// with `make` are handler factories (recordingsController) and return such a
// handler. Nothing here touches the database, FreeSWITCH or files.
import fs from 'node:fs';
import path from 'node:path';

const BACKEND = path.resolve(import.meta.dirname, '../../..');

export function exportedNames(relPath) {
  const src = fs.readFileSync(path.join(BACKEND, relPath), 'utf8');
  const names = new Set();
  for (const m of src.matchAll(/^export\s+(?:async\s+)?function\s+(\w+)/gm)) names.add(m[1]);
  for (const m of src.matchAll(/^export\s+(?:const|let)\s+(\w+)/gm)) names.add(m[1]);
  return [...names];
}

export function stubHandler(name) {
  return function reached(_req, res) {
    res.set('x-reached', name);
    res.status(200).json({ reached: name });
  };
}

export function stubModule(relPath) {
  const out = {};
  for (const name of exportedNames(relPath)) {
    out[name] = name.startsWith('make') ? () => stubHandler(name) : stubHandler(name);
  }
  return out;
}
