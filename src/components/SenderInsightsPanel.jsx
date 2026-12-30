import React from 'react';
import { useT } from '../i18n/index.js';
import { motion } from 'framer-motion';
import { useSenderInsights } from '../hooks/useSenderInsights';
import { formatDateOnly } from '../utils/dateFormat';
import { Private } from './privacy/Private';

// `masked`: the value names people (subjects, account addresses).
function StatRow({ label, value, masked = false }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-0.5 min-w-0">
      <span className="text-xs text-mail-text-muted whitespace-nowrap shrink-0">{label}</span>
      <span className="text-xs text-mail-text text-right truncate min-w-0">{masked ? <Private kind="text">{value}</Private> : value}</span>
    </div>
  );
}

export function SenderInsightsPanel({ senderEmail, email = null }) {
  const t = useT();
  const insights = useSenderInsights(senderEmail, email);

  if (!insights) return null;

  const { totalReceived, totalSent, total, firstDate, lastDate, frequency, topSubjects, accountsUsed } = insights;

  const formatDate = (d) => {
    const result = formatDateOnly(d, { alwaysShowYear: true });
    return result || '-';
  };

  return (
    <motion.div
      initial={{ height: 0, opacity: 0 }}
      animate={{ height: 'auto', opacity: 1 }}
      exit={{ height: 0, opacity: 0 }}
      transition={{ duration: 0.2, ease: 'easeInOut' }}
      className="overflow-hidden"
    >
      <div data-testid="sender-insights-panel" className="mx-4 mb-2 px-3 py-2.5 rounded-lg border border-mail-border overflow-hidden"
           style={{ backgroundColor: 'color-mix(in srgb, var(--mail-surface) 60%, transparent)' }}>
        <div className="space-y-0.5">
          <StatRow
            label={t('senderInsights.exchanged')}
            value={t('senderInsights.exchangedValue', { received: totalReceived, sent: totalSent, total })}
          />
          {firstDate && (
            <StatRow label={t('mobile.sender.firstContact')} value={formatDate(firstDate)} />
          )}
          {lastDate && (
            <StatRow label={t('senderInsights.lastContact')} value={formatDate(lastDate)} />
          )}
          <StatRow label={t('mobile.sender.frequency')} value={frequency ? t('mobile.sender.perMonth', { n: frequency }) : t('mobile.sender.lessThanMonthly')} />
          {topSubjects.length > 0 && (
            <StatRow
              label={t('senderInsights.topics')}
              value={topSubjects.join(', ')}
              masked
            />
          )}
          {accountsUsed.length >= 2 && (
            <StatRow
              label={t('senderInsights.accounts')}
              value={accountsUsed.join(', ')}
              masked
            />
          )}
        </div>
      </div>
    </motion.div>
  );
}
