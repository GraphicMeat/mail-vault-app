import { mailboxLabel } from './imapUtf7';

/** The names above a folder and its own, as shown. A list without a delimiter still tells it: it
 *  is the character before the name at the end of the path. */
function trailOf({ path, name, delimiter }) {
  const full = String(path || '');
  const leaf = String(name || full);
  const found = delimiter || (full !== leaf && full.endsWith(leaf) ? full.charAt(full.length - leaf.length - 1) : null);
  return (found ? full.split(found) : [leaf]).map(mailboxLabel);
}

/**
 * What a picker that lists folders without their tree calls each one: `Map(path -> label)`. A name
 * another row shares goes up its path, parent by parent, until the two differ.
 */
export function folderPickerLabels(folders) {
  const rows = (folders || []).map(folder => ({ path: folder.path, trail: trailOf(folder), depth: 1 }));
  const label = row => row.trail.slice(-row.depth).join(' \u203a ');
  for (;;) {
    const seen = new Map();
    for (const row of rows) seen.set(label(row), (seen.get(label(row)) || 0) + 1);
    const twins = rows.filter(row => seen.get(label(row)) > 1 && row.depth < row.trail.length);
    if (!twins.length) return new Map(rows.map(row => [row.path, label(row)]));
    for (const row of twins) row.depth += 1;
  }
}
