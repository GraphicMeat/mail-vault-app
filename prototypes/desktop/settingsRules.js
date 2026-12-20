// Match the collections adapter's stable identity, including copies moved
// between folders. No AI endpoint is involved in preview or backfill.
const key = (m) => m.accountId + '|' + (m.messageId || m.mailbox + '|' + m.uid);
const lower = (value) => String(value ?? '').toLowerCase();
const field = (scope, id, name, kind, options = []) => ({ id, scope, name, kind, options });

function samples({ mail, backend }) {
  const inbox = mail().filter((m) => m.mailbox === 'INBOX');
  const fields = [
    field('*', 'stage', 'Review', 'select', [
      { id: 'pending', label: 'To review', color: '#b96d0f' },
      { id: 'approved', label: 'Approved', color: '#208568' },
    ]),
    ...backend.accounts.flatMap((a, i) => [
      field(a.id, 'due-' + i, 'Due date', 'date'),
      field(
        a.id,
        'ref-' + i,
        ['Client', 'Project', 'Reference', 'Supplier', 'Trip'][i] || 'Reference',
        'text',
      ),
    ]),
  ];
  const values = {};
  inbox.slice(0, 6).forEach((m, i) => {
    values[key(m)] = { stage: i % 2 ? 'approved' : 'pending' };
  });
  const rules = [
    {
      id: 'studio-review',
      name: 'Client proofs',
      instruction: 'Find rounds of artwork, proof reviews and campaign mockups.',
      constraints: { mailbox: 'INBOX' },
      tagId: 'proofs',
      inboxAction: 'keep',
      minConfidence: 0.7,
      enabled: true,
      allowRemote: false,
      provider: null,
    },
  ];
  return { fields, values, rules, batches: {}, next: 1 };
}

function candidates(messages, rule, { accountId, limit = 200 }) {
  if (!rule) throw new Error('Choose a saved rule.');
  const c = rule.constraints || {};
  const words = lower(rule.instruction)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(
      (w) =>
        w.length >= 4 &&
        ![
          'find',
          'from',
          'with',
          'that',
          'this',
          'mail',
          'about',
          'messages',
          'emails',
          'have',
          'which',
          'only',
        ].includes(w),
    )
    .map((w) => w.replace(/s$/, ''));
  const consent = (wanted, value) => wanted == null || wanted === Boolean(value);
  return messages
    .filter((m) => {
      if (m.accountId !== accountId) return false;
      const age = (Date.now() - Date.parse(m.date)) / 86400000;
      const address = lower(m.from?.address);
      return (
        (!c.fromDomain || address.endsWith('@' + lower(c.fromDomain))) &&
        (!c.fromAddress || address === lower(c.fromAddress)) &&
        (!c.mailbox || lower(m.mailbox) === lower(c.mailbox)) &&
        (!c.subjectContains || lower(m.subject).includes(lower(c.subjectContains))) &&
        consent(c.hasAttachments, m.hasAttachments) &&
        consent(c.listIdPresent, m.listId || m.listUnsubscribe) &&
        (c.olderThanDays == null || age >= c.olderThanDays) &&
        (c.newerThanDays == null || age <= c.newerThanDays)
      );
    })
    .slice(0, limit)
    .map((m) => {
      const { mailbox, messageId, uid, subject } = m;
      const text = lower([subject, m.from?.name, m.from?.address, m.snippet].join(' '));
      const confidence = !words.length || words.some((w) => text.includes(w)) ? 0.96 : 0.15;
      return {
        accountId,
        mailbox,
        messageId,
        uid,
        subject,
        confidence,
        matched: confidence >= rule.minConfidence,
      };
    });
}

export function settingsRules(ctx, state = samples(ctx)) {
  const { saved, mail, rpc, emit } = ctx;
  const scopeFields = (scope) =>
    state.fields.filter((f) => f.scope === scope).map((f, position) => ({ ...f, position }));
  const readItems = (items) => {
    const missing = items.some((m) => !m.messageId) && mail();
    return items.map((m) =>
      key(
        (!m.messageId &&
          missing.find((x) => x.accountId === m.accountId && x.mailbox === m.mailbox && x.uid === m.uid)) ||
          m,
      ),
    );
  };
  async function apply(rule, p) {
    const rows = candidates(mail(), rule, p);
    const matches = rows.filter((m) => m.matched);
    const { tags } = await rpc('tags.for_messages', { items: matches });
    const items = matches.filter((m, i) => !tags[i].includes(rule.tagId));
    const batchId = 'batch-' + state.next++;
    const progress = {
      batchId,
      ruleId: rule.id,
      processed: rows.length,
      total: rows.length,
      matched: matches.length,
    };
    emit('auto-tag-backfill-progress', progress);
    const { count } = await rpc('tags.assign', { tagId: rule.tagId, items });
    emit('tags-assigned', { tagId: rule.tagId, items });
    state.batches[batchId] = { tagId: rule.tagId, items };
    const result = { ...progress, assigned: count };
    emit('auto-tag-backfill-complete', result);
    return saved(result);
  }
  async function undo(id) {
    const batch = state.batches[id];
    if (!batch) return { removed: 0 };
    const { count } = await rpc('tags.unassign', batch);
    delete state.batches[id];
    return saved({ removed: count, tagId: batch.tagId });
  }
  async function receive(params) {
    const row = await ctx.backend.invoke('demo_receive_mail', params);
    for (const rule of state.rules) {
      if (!rule.enabled) continue;
      const items = candidates([row], rule, params).filter((m) => m.matched);
      if (!items.length) continue;
      const assignment = { tagId: rule.tagId, items };
      await rpc('tags.assign', assignment);
      emit('tags-assigned', assignment);
    }
    return row;
  }
  function handle(method, p) {
    switch (method) {
      case 'fields.list':
        return [...scopeFields('*'), ...scopeFields(p.accountId)];
      case 'fields.save': {
        const field = structuredClone(p.field);
        const i = state.fields.findIndex((f) => f.id === field.id);
        if (i < 0) state.fields.push(field);
        else state.fields[i] = field;
        return saved(field);
      }
      case 'fields.reorder': {
        const fields = state.fields;
        const i = fields.findIndex((f) => f.id === p.id);
        if (i < 0) return null;
        const group = fields.filter((f) => f.scope === fields[i].scope);
        const other = group[group.indexOf(fields[i]) + p.delta];
        if (!other) return null;
        const j = fields.indexOf(other);
        [fields[i], fields[j]] = [fields[j], fields[i]];
        return saved();
      }
      case 'fields.delete':
        state.fields = state.fields.filter((f) => f.id !== p.id);
        for (const values of Object.values(state.values)) delete values[p.id];
        return saved();
      case 'fields.copy': {
        const copies = state.fields
          .filter((f) => p.fieldIds.includes(f.id))
          .map((f) => ({
            ...structuredClone(f),
            id: 'copy-' + state.next++,
            scope: p.accountId,
          }));
        state.fields.push(...copies);
        return saved(copies);
      }
      case 'fields.option_usage': {
        const counts = {};
        for (const values of Object.values(state.values)) {
          for (const value of [values[p.fieldId]].flat()) if (value) counts[value] = (counts[value] || 0) + 1;
        }
        return counts;
      }
      case 'fields.values':
        return { values: readItems(p.items).map((k) => state.values[k] || {}) };
      case 'fields.set': {
        const [k] = readItems([p.item]);
        const values = (state.values[k] ??= {});
        if (p.value == null || p.value === '') delete values[p.fieldId];
        else values[p.fieldId] = structuredClone(p.value);
        return saved();
      }
      case 'demo_receive_mail':
        return receive(p);
      case 'auto_tags.list':
        return state.rules;
      case 'auto_tags.create':
      case 'auto_tags.update': {
        const rule = { ...structuredClone(p.rule), id: p.id || 'rule-' + state.next++ };
        const i = state.rules.findIndex((r) => r.id === rule.id);
        if (i < 0) state.rules.push(rule);
        else state.rules[i] = rule;
        return saved(rule);
      }
      case 'auto_tags.delete':
        state.rules = state.rules.filter((r) => r.id !== p.id);
        return saved();
      case 'auto_tags.preview':
      case 'auto_tags.backfill': {
        const rule = p.rule || state.rules.find((r) => r.id === p.ruleId);
        return method === 'auto_tags.preview' ? { candidates: candidates(mail(), rule, p) } : apply(rule, p);
      }
      case 'auto_tags.undo_backfill':
        return undo(p.batchId);
    }
  }
  return { state, handle };
}
