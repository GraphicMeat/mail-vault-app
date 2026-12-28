import { MobileImport } from '../../ui/mail/MobileImport';
// "Set up the mobile app" and "Move to another computer" (views/AccountTransferView.jsx) in the
// desktop context, so it keeps working where it is rendered bare.
import React from 'react';
import { withDesktopEnv } from './DesktopViewEnv';
import { SettingsPageLayout } from '../ui/SettingsForm';
import { AccountTransferView } from './views/AccountTransferView';

const View = withDesktopEnv(AccountTransferView);

// Phones receive setup codes and export their own accounts through the system share sheet.
export function AccountTransfer(props) {
  const view = import.meta.env.ARIA_PHONE ? <><MobileImport /><View {...props} onSetupPhone={undefined} onImportAccounts={undefined} /></> : <View {...props} />;
  return props.page ? <SettingsPageLayout>{view}</SettingsPageLayout> : view;
}
