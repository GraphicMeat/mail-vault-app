/** Keys in a fixed order and one line per drawn thing, so a changed number is one changed line. */
export const lines = parts => '{\n' + Object.keys(parts).sort().map(key => {
  const { draws, ...rest } = parts[key];
  const head = JSON.stringify(rest).slice(1, -1);
  return `  ${JSON.stringify(key)}: {${head}, "draws": [${draws.map(d => '\n    ' + JSON.stringify(d)).join(',')}]}`;
}).join(',\n') + '\n}\n';
