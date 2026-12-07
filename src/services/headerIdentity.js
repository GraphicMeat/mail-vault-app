/** Native fetch/cache provenance, carried by its original row through UI merges. */
export function nativeIdentityOf(value, accountId, mailbox) {
  if (!value || value.accountId !== accountId || value.mailbox !== mailbox
      || typeof value.originHash !== 'string' || !value.originHash) return null;
  return Object.freeze({ accountId, mailbox, uidValidity: value.uidValidity ?? null, originHash: value.originHash,
    ...(typeof value.jmapMailboxId === 'string' && value.jmapMailboxId ? { jmapMailboxId: value.jmapMailboxId } : {}),
  });
}

/** The row's own generation: the app's binding, else the daemon's stamp. */
const ownIdentity = row => row?._nativeIdentity || row?.nativeIdentity || null;

export function bindNativeRows(rows, identity, accountId, mailbox, expected) {
  const proof = nativeIdentityOf(identity, accountId, mailbox);
  return (rows || []).map(row => {
    // A retained row already has its own association. A fresh batch cannot adopt it.
    // The daemon stamps `nativeIdentity` on every row it returns; binding from
    // the batch is the fallback for a row it did not stamp.
    const own = ownIdentity(row);
    const original = own ? nativeIdentityOf(own, accountId, mailbox) : proof;
    if (!original) return row;
    const bound = { ...row, _nativeIdentity: original };
    // Only a row the app already bound is retained; a fresh row (stamped by
    // the daemon or not) takes the batch's expectation.
    if (!row._nativeIdentity && expected !== undefined) {
      bound._nativeExpectedIdentity = expected === null ? null : nativeIdentityOf(expected, accountId, mailbox);
    }
    return bound;
  });
}

export function bindNativeBatch(batch, accountId, mailbox) {
  if (!batch) return batch;
  const nativeIdentity = nativeIdentityOf(batch.nativeIdentity, accountId, mailbox);
  return { ...batch, nativeIdentity, emails: bindNativeRows(batch.emails, nativeIdentity, accountId, mailbox, batch.nativeExpectedIdentity) };
}

export function coherentNativeIdentity(rows, accountId, mailbox) {
  if (!rows?.length) return null;
  const proof = nativeIdentityOf(ownIdentity(rows[0]), accountId, mailbox);
  if (!proof) return null;
  return rows.every(row => {
    const own = nativeIdentityOf(ownIdentity(row), accountId, mailbox);
    return own && own.originHash === proof.originHash && own.uidValidity === proof.uidValidity
      && own.jmapMailboxId === proof.jmapMailboxId;
  }) ? proof : null;
}


/** Capture the actual clicked/selected row synchronously, before any await.
 * Local hints are presentation only; native code resolves real provenance.
 */
export function captureSelectionSnapshot(row, accountId, mailbox) {
  if (!row || !accountId || !mailbox || mailbox === 'UNIFIED') return null;
  const messageIdPresent = Object.hasOwn(row, 'messageId') || Object.hasOwn(row, 'message_id');
  const messageId = row.messageId ?? row.message_id ?? null;
  const nativeIdentity = nativeIdentityOf(ownIdentity(row), accountId, mailbox);
  return Object.freeze({
    accountId, mailbox, uid: row.uid,
    nativeIdentity,
    messageIdPresent, messageId,
    graphId: typeof row._graphId === 'string' ? row._graphId : null,
    jmapId: typeof row._jmapId === 'string' ? row._jmapId : null,
    localIdentity: Object.freeze({ source: typeof row.source === 'string' ? row.source : null, staged: row._localStaged === true }),
    // The daemon read this row before its folder had a generation: the
    // delete proves the folder live by Message-ID (only ever true when set).
    ...(!nativeIdentity && row.identityPending === true ? { identityPending: true } : {}),
  });
}

/** Filter companion evidence together with every direct selection Set write. */
export function retainSelectionSnapshots(snapshots, keys) {
  return new Map([...keys].map(key => [key, snapshots?.get(key) ?? null]));
}
