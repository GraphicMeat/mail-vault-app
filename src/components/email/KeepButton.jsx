import React from 'react';
import { BookmarkCheck, BookmarkPlus } from 'lucide-react';
import { Button } from '../ui/Button';
import { useKeepToggle } from './useKeepToggle';
import { useT } from '../../i18n/index.js';

/// The reader's bookmark toggle (useKeepToggle.js): a thread header keeps the whole thread,
/// `email` one message. A kept email sits in the dock until it is closed there or un-kept here.
export function KeepButton({ email = null, thread = null }) {
  const t = useT();
  const { kept, toggle, available } = useKeepToggle({ email, thread });
  const label = kept ? t('keep.remove') : thread ? t('keep.addThread') : t('keep.add');
  const Icon = kept ? BookmarkCheck : BookmarkPlus;
  return (
    <Button variant="ghost" icon size="sm" data-testid="keep-toggle" aria-pressed={kept} aria-label={label} title={label}
      disabled={!available} onClick={toggle}>
      <Icon size={16} />
    </Button>
  );
}
