// "Set up the mobile app" and "Move to another computer" (views/AccountTransferView.jsx) in the
// desktop context, so it keeps working where it is rendered bare.
import React from 'react';
import { withDesktopEnv } from './DesktopViewEnv';
import { AccountTransferView } from './views/AccountTransferView';

const View = withDesktopEnv(AccountTransferView);

// On the phone only Export: the phone is the mobile app, and it brings accounts in by QR code,
// not by a transfer file.
export function AccountTransfer(props) {
  return import.meta.env.ARIA_PHONE ? <View {...props} onSetupPhone={undefined} onImportAccounts={undefined} /> : <View {...props} />;
}
