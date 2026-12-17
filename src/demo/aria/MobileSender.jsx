import React, { useState } from 'react';
import { SenderPicker } from '../../ui/aria/SenderPicker';
import { fromGroups } from '../../mobile/compose/fromChoices';
import { accountColor } from '../../mobile/accountColor';
import { useT } from '../../mobile/i18n';

export default function MobileSender({
  account,
  address,
  disabled,
  accounts,
  loadSettings,
  onPick,
}) {
  const [loaded, setLoaded] = useState(new Map());
  const t = useT();
  const options = fromGroups(accounts, loaded).flatMap(({ account: a, identities }) =>
    identities.map((i) => ({
      value: a.id + ' ' + i.address,
      address: i.address,
      color: accountColor(a),
      name: (i.label.includes('<') && i.label.split('<')[0].trim()) || a.displayName || a.name,
    })),
  );
  return (
    <SenderPicker
      options={options}
      disabled={disabled}
      ariaLabel={t('mobile.compose.fromTitle')}
      value={account.id + ' ' + address}
      onOpen={() =>
        accounts.forEach((a) =>
          loadSettings(a.id).then((s) => setLoaded((prev) => new Map(prev).set(a.id, s))),
        )
      }
      onChange={(key) => {
        const [accountId, address] = key.split(' ');
        onPick({ accountId, address });
      }}
    />
  );
}
