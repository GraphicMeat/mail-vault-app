// Settings > Templates as a view: the reusable messages compose inserts, a name and a plain-text
// body each. `templates`: `[{ id?, name, body }]` (an imported one may have no id: its index keys
// it). `onAdd(name, body)`, `onUpdate(index, template, { name, body })` and `onRemove(index,
// template)` change the list; each may return a promise, and the form closes once an add or an
// update resolves to anything but `false` (the phone keeps it open when its write is refused).
// The form edits a template, not a place in the list: its id, or (without one) the template
// itself, is found again at Save, so a list that changed meanwhile saves onto the right one, and
// one that was removed meanwhile saves nothing. Under the body, chips insert the fill-in fields
// (utils/templateFields.js) at the cursor.
import React, { useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { FileText, Trash2, Plus, PenTool, Save } from 'lucide-react';
import { SettingsPageLayout, SettingsCard } from '../../ui/SettingsForm';
import { useT } from './viewContext';
import { TEMPLATE_FIELDS, templateFieldToken } from '../../../utils/templateFields';

export function TemplatesView({ templates, onAdd, onUpdate, onRemove, notice = null }) {
  const t = useT();
  const [templateForm, setTemplateForm] = useState(null); // null | { mode: 'add' } | { mode: 'edit', id, tpl }
  const [templateName, setTemplateName] = useState('');
  const [templateBody, setTemplateBody] = useState('');
  const bodyRef = useRef(null);

  // A fill-in field chip puts its token where the cursor is (over a selection), then puts the
  // cursor after it, as typing it would.
  const insertField = (token) => {
    const el = bodyRef.current;
    const value = el ? el.value : templateBody;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? start;
    const next = value.slice(0, start) + token + value.slice(end);
    if (el) el.value = next;
    setTemplateBody(next);
    if (el) {
      const caret = start + token.length;
      el.focus();
      el.setSelectionRange(caret, caret);
    }
  };

  const close = () => {
    setTemplateForm(null);
    setTemplateName('');
    setTemplateBody('');
  };
  const submit = async () => {
    const name = templateName.trim();
    const body = templateBody.trim();
    if (!name || !body) return;
    if (templateForm.mode === 'add') {
      if ((await onAdd(name, body)) !== false) close();
      return;
    }
    const { id, tpl } = templateForm;
    let index = id != null ? templates.findIndex((x) => x.id === id) : templates.indexOf(tpl);
    // The phone's list is read again after each write: the same template, equal but not the same object.
    if (index < 0 && id == null) index = templates.findIndex((x) => x.id == null && x.name === tpl.name && x.body === tpl.body);
    if (index < 0) { close(); return; }
    if ((await onUpdate(index, templates[index], { name, body })) !== false) close();
  };

  return (
    <SettingsPageLayout>
      <SettingsCard data-testid="settings-templates" icon={FileText} headingClassName="mb-4" title={t('settings.templates.emailTemplates')}>
        <p className="text-sm text-mail-text-muted mb-4">
          {t('settings.templates.createReusableTemplatesCommonEmails')}
        </p>

        <div className="space-y-3">
          {templates.map((tpl, index) => (
            // eslint-disable-next-line react/no-array-index-key -- an imported template may have no id
            <div key={tpl.id ?? `#${index}`} className="flex items-center justify-between p-3 bg-mail-bg rounded-lg">
              <div className="flex-1 min-w-0 mr-3">
                <div className="text-sm font-medium text-mail-text truncate" dir="auto">{tpl.name}</div>
                <div className="text-xs text-mail-text-muted truncate" dir="auto">
                  {(tpl.body || '').length > 50 ? tpl.body.slice(0, 50) + '...' : tpl.body}
                </div>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  onClick={() => {
                    setTemplateForm({ mode: 'edit', id: tpl.id ?? null, tpl });
                    setTemplateName(tpl.name || '');
                    setTemplateBody(tpl.body || '');
                  }}
                  className="p-1.5 text-mail-text-muted hover:text-mail-text hover:bg-mail-border rounded-lg transition-colors"
                  title={t('settings.templates.editTemplate')}
                  aria-label={`${t('settings.templates.editTemplate')}: ${tpl.name}`}
                >
                  <PenTool size={14} />
                </button>
                <button
                  onClick={() => onRemove(index, tpl)}
                  className="p-1.5 text-mail-text-muted hover:text-mail-danger hover:bg-mail-border rounded-lg transition-colors"
                  title={t('settings.templates.deleteTemplate')}
                  aria-label={`${t('settings.templates.deleteTemplate')}: ${tpl.name}`}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </div>
          ))}

          {templates.length === 0 && !templateForm && (
            <div className="text-sm text-mail-text-muted text-center py-3">
              {t('settings.templates.noTemplatesYetCreateOne')}
            </div>
          )}

          <AnimatePresence>
            {templateForm && (
              <motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                exit={{ opacity: 0, height: 0 }}
                className="overflow-hidden"
              >
                <div className="p-4 bg-mail-bg rounded-lg border border-mail-border space-y-3">
                  <div>
                    <label className="block text-sm font-medium text-mail-text mb-1">
                      {t('settings.templates.templateName')}
                    </label>
                    <input aria-label={t('settings.templates.templateName')}
                      type="text"
                      dir="auto"
                      value={templateName}
                      onChange={(e) => setTemplateName(e.target.value)}
                      placeholder={t('settings.templates.eGFollowUpThank')}
                      className="w-full px-3 py-2 bg-mail-surface border border-mail-border rounded-lg
                                text-sm text-mail-text placeholder-mail-text-muted
                                focus:border-mail-accent focus:outline-none transition-colors"
                      autoFocus
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-mail-text mb-1">
                      {t('settings.templates.templateBody')}
                    </label>
                    <textarea aria-label={t('settings.templates.templateBody')}
                      ref={bodyRef}
                      dir="auto"
                      value={templateBody}
                      onChange={(e) => setTemplateBody(e.target.value)}
                      placeholder={t('settings.templates.writeTemplateContentHere')}
                      rows={5}
                      className="w-full px-3 py-2 bg-mail-surface border border-mail-border rounded-lg
                                text-sm text-mail-text placeholder-mail-text-muted
                                focus:border-mail-accent focus:outline-none transition-colors resize-y"
                    />
                    <div data-testid="template-fill-in-fields" className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-mail-text-muted">
                      <span>{t('settings.templates.fillInFields')}</span>
                      {TEMPLATE_FIELDS.map((field) => (
                        <button
                          key={field}
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => insertField(templateFieldToken(field))}
                          className="px-1.5 py-0.5 rounded-md border border-mail-border bg-mail-surface font-mono text-mail-text
                                    hover:border-mail-accent hover:text-mail-accent-text transition-colors"
                        >
                          {templateFieldToken(field)}
                        </button>
                      ))}
                    </div>
                    <p className="mt-1 text-xs text-mail-text-muted">{t('settings.templates.fillInFieldsHint')}</p>
                  </div>
                  <div className="flex items-center gap-2 justify-end">
                    <button
                      onClick={close}
                      className="px-3 py-1.5 text-sm text-mail-text-muted hover:text-mail-text
                                hover:bg-mail-border rounded-lg transition-colors"
                    >
                      {t('common.cancel')}
                    </button>
                    <button
                      onClick={submit}
                      disabled={!templateName.trim() || !templateBody.trim()}
                      className="px-3 py-1.5 text-sm bg-mail-accent-fill text-white rounded-lg
                                hover:opacity-90 transition-all disabled:opacity-50 disabled:cursor-not-allowed
                                flex items-center gap-1.5"
                    >
                      <Save size={14} />
                      {templateForm.mode === 'add' ? t('common.save') : t('settings.accounts.update')}
                    </button>
                  </div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {!templateForm && (
            <button
              onClick={() => {
                setTemplateForm({ mode: 'add' });
                setTemplateName('');
                setTemplateBody('');
              }}
              className="flex items-center gap-2 px-3 py-2 text-sm text-mail-accent-text
                        hover:bg-mail-bg rounded-lg transition-colors w-full justify-center
                        border border-dashed border-mail-border hover:border-mail-accent"
            >
              <Plus size={14} />
              {t('settings.templates.addTemplate')}
            </button>
          )}
        </div>
      </SettingsCard>
      {notice}
    </SettingsPageLayout>
  );
}
