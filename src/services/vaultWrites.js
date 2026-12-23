/// The flag writes to the vault now under way, one chain per folder
/// (`accountId|mailbox`): kept by messageMutations, waited on by whoever reads
/// the vault back.
export const vaultTails = new Map();

/// Resolves once they are done, or null with none under way.
export const vaultWrites = () => (vaultTails.size ? Promise.all([...vaultTails.values()]) : null);
