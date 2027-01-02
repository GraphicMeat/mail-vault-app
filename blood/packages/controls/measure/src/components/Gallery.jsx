// MailVault's own controls, one of each, drawn by the app's own code. measure.mjs reads them.
// In a folder named src/components so that the app's plugin swaps them as it does for the app.
import '@app/index-styles';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { Archive, Info, Mail, Search, Settings, Shield, Loader } from 'lucide-react';
import { Button } from '@app/components/ui/Button';
import { ToggleSwitch } from '@app/components/ui/ToggleSwitch';
import { SettingRow } from '@app/components/ui/SettingRow';
import { SettingsCard, SettingsSection } from '@app/components/ui/SettingsForm';
import { SegmentedChoice } from '@app/components/ui/SegmentedChoice';
import { ChoiceCards } from '@app/components/ui/ChoiceCards';
import { TabBar } from '@app/components/ui/SettingsTabs';
import { Combobox } from '@app/components/ui/Combobox';
import { Spin } from '@app/components/ui/SpinField';
import { InfoPopover } from '@app/components/ui/InfoPopover';
import { ProgressRing } from '@app/components/ui/ProgressRing';
import { Avatar } from '@app/components/ui/Avatar';
import { AccountAvatar } from '@app/components/ui/AccountAvatar';
import { TypeaheadChipsView } from '@app/components/settings/views/TypeaheadChipsView';

const query = new URLSearchParams(location.search);
document.documentElement.dataset.theme = query.get('theme') || 'light';
document.documentElement.dataset.palette = query.get('palette') || 'blue';

const none = () => {};
const W = 300;
// `at`: the element to read, the first one by default. `subs`: elements inside it to read too.
const Item = ({ k, at, subs, states, w, children }) => (
  <div data-k={k} data-at={at} data-subs={subs && JSON.stringify(subs)} data-states={states} style={{ width: w, minWidth: 0 }}>{children}</div>
);
const Row = ({ children }) => <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: 14, margin: '10px 0' }}>{children}</div>;
const live = 'hover press focus';
const INPUT = 'w-full px-3 py-2 bg-mail-bg border border-mail-border rounded-lg text-sm text-mail-text placeholder-mail-text-muted focus:outline-none focus:border-mail-accent';
const SELECT = 'w-full px-4 py-2.5 bg-mail-bg border border-mail-border rounded-lg text-mail-text focus:border-mail-accent transition-all cursor-pointer';
const choices = [{ value: 'a', label: 'Compact' }, { value: 'b', label: 'Regular' }, { value: 'c', label: 'Wide', disabled: true }];
const picks = [{ value: 'a', label: 'Blue' }, { value: 'b', label: 'Sage' }];

function Gallery() {
  return <div className="settings-content" style={{ padding: 20, width: 1180, color: 'var(--mail-text)' }}>
    <Row>{['primary', 'secondary', 'danger', 'subtle', 'accentTint', 'dangerTint', 'ghost', 'link'].map(v =>
      <Item key={v} k={`button.${v}`} states={live}><Button variant={v} size="sm">Save changes</Button></Item>)}</Row>
    <Row>{['primary', 'secondary', 'danger', 'subtle', 'accentTint', 'dangerTint', 'ghost', 'link'].map(v =>
      <Item key={v} k={`button.${v}.disabled`}><Button variant={v} size="sm" disabled>Save changes</Button></Item>)}</Row>
    <Row>{['xs', 'sm', 'md', 'lg'].flatMap(s => ['primary', 'secondary'].map(v =>
      <Item key={s + v} k={`button.${v}.${s}`} subs={{ icon: 'svg' }}><Button variant={v} size={s}><Archive size={14} />Archive</Button></Item>))}
      {['xs', 'sm', 'md', 'lg'].map(s => <Item key={s} k={`button.busy.${s}`} subs={{ icon: 'svg' }}><Button variant="primary" size={s} loading>Saving</Button></Item>)}
      <Item k="button.pill" ><Button variant="primary" size="sm" pill>Try it</Button></Item></Row>
    <Row>{[['xs', 14], ['sm', 16], ['md', 18]].map(([s, n]) =>
      <Item key={s} k={`icon_button.${s}`} states={live} subs={{ icon: 'svg' }}><Button variant="ghost" size={s} icon aria-label="Archive"><Archive size={n} /></Button></Item>)}
      <Item k="icon_button.desk" states={live} subs={{ icon: 'svg' }}><button className="desk-icon" aria-label="Filters"><Settings size={18} /></button></Item>
      <Item k="icon_button.desk.open"><button className="desk-icon" aria-label="Filters" aria-expanded="true"><Settings size={18} /></button></Item>
      <Item k="icon_button.info" states={live} subs={{ icon: 'svg' }}><InfoPopover label="More">text</InfoPopover></Item>
      <Item k="toolbar_button" states={live} subs={{ icon: 'svg' }}><button className="mail-toolbar-button"><Archive size={14} />Archive</button></Item>
      <Item k="toolbar_button.active"><button className="mail-toolbar-button is-active"><Archive size={14} />Archive</button></Item>
      <Item k="toolbar_button.disabled"><button className="mail-toolbar-button" disabled><Archive size={14} />Archive</button></Item></Row>
    <Row>{[['off', false], ['on', true]].flatMap(([n, on]) => [
      <Item key={n} k={`switch.${n}`} at=".toggle-switch" subs={{ knob: '::after' }} states={live}><ToggleSwitch active={on} label="Sync" onClick={none} /></Item>,
      <Item key={n + 'd'} k={`switch.${n}.disabled`} at=".toggle-switch"><ToggleSwitch active={on} label="Sync" disabled onClick={none} /></Item>])}
      {[['off', false], ['on', true]].map(([n, on]) => <Item key={n} k={`checkbox.${n}`} at=".review-check" subs={{ icon: 'svg' }} states={live}><input type="checkbox" aria-label="Pick" checked={on} onChange={none} /></Item>)}
      <Item k="checkbox.mixed" at=".review-check"><input type="checkbox" aria-label="Pick" aria-checked="mixed" checked={false} onChange={none} /></Item>
      <Item k="checkbox.disabled" at=".review-check"><input type="checkbox" aria-label="Pick" checked={false} disabled onChange={none} /></Item>
      <Item k="checkbox.label" subs={{ box: '.review-check' }}><label className="flex items-center gap-2 text-sm text-mail-text cursor-pointer"><input type="checkbox" checked onChange={none} /><span>Keep a copy</span></label></Item></Row>
    <Row>
      <Item k="field.settings" w={W} states="hover focus"><input className="settings-input" type="text" aria-label="Name" value="Ona" onChange={none} /></Item>
      <Item k="field.settings.hint" w={W}><input className="settings-input" type="text" aria-label="Name" placeholder="Your name" value="" onChange={none} /></Item>
      <Item k="field.settings.disabled" w={W}><input className="settings-input" type="text" aria-label="Name" value="Ona" disabled onChange={none} /></Item>
      <Item k="field.form" w={W} states="hover focus"><input className={INPUT} type="text" aria-label="Server" value="imap.example.com" onChange={none} /></Item>
      <div className="setting-row-control" style={{ width: W }} data-k="field.row" data-states="hover focus"><input type="text" aria-label="Name" value="Ona" onChange={none} /></div>
      <div className="settings-editor-field-control" style={{ width: W }} data-k="field.editor" data-states="hover focus"><input type="text" aria-label="Name" value="Ona" onChange={none} /></div>
      <div className="settings-editor-field-control" style={{ width: W }} data-k="text_area.editor" data-states="hover focus"><textarea aria-label="Notes" value="Two lines" onChange={none} /></div>
      <Item k="text_area.form" w={W} states="hover focus"><textarea rows={4} className={INPUT} aria-label="Notes" value="Two lines" onChange={none} /></Item>
      <div className="settings-window" style={{ width: W, height: 'auto', display: 'block', overflow: 'visible', borderRadius: 0 }}><div data-k="search_field" data-subs='{"icon":"svg","text":"input"}'><label className="settings-search" style={{ margin: 0 }}><Search size={15} /><input type="text" aria-label="Search" placeholder="Search settings" value="" onChange={none} /></label></div></div>
      <Item k="number_field" at="input" subs={{}} states="focus"><Spin label="Hours" value={9} testId="spin" onType={none} onStep={none} /></Item>
      <Item k="number_field.step" at="[data-testid=spin2-up]" subs={{ icon: 'svg' }} states="hover press"><Spin label="Hours" value={9} testId="spin2" onType={none} onStep={none} /></Item>
    </Row>
    <Row>
      <Item k="select.settings" w={W} at="button" subs={{ icon: 'svg' }} states={live}><select className={SELECT} aria-label="Every" value="5" onChange={none}><option value="5">Every 5 minutes</option></select></Item>
      <Item k="select.settings.disabled" w={W} at="button"><select className={SELECT} aria-label="Every" disabled value="5" onChange={none}><option value="5">Every 5 minutes</option></select></Item>
      <Item k="select.form" w={W} at="button" subs={{ icon: 'svg' }} states={live}><select className={INPUT} aria-label="Every" value="5" onChange={none}><option value="5">Every 5 minutes</option></select></Item>
      <Item k="select.small" w={W} at="button" subs={{ icon: 'svg' }} states={live}><select aria-label="Every" value="5" onChange={none}><option value="5">Every 5 minutes</option></select></Item>
      <Item k="combo_box" w={W} at=".review-combo" subs={{ text: 'input', icon: 'svg' }} states="hover focus"><Combobox ariaLabel="Zone" options={picks} value="a" onChange={none} /></Item>
    </Row>
    <Row>
      <Item k="segmented" at=".segmented-choice" subs={{ on: 'label:nth-child(2)', off: 'label:nth-child(1)', disabled: 'label:nth-child(3)' }}><SegmentedChoice label="Density" options={choices} value="b" onChange={none} /></Item>
      <Item k="segmented.off" at="label:nth-child(1)" states="hover press"><SegmentedChoice label="Density" options={choices} value="b" onChange={none} /></Item>
      <Item k="segmented.on" at="label:nth-child(2)" states={live}><SegmentedChoice label="Density" options={choices} value="b" onChange={none} /></Item>
      <Item k="tabs" at=".tab-bar" subs={{ on: '.tab-bar-tab:nth-child(1)', off: '.tab-bar-tab:nth-child(2)' }}><TabBar label="Pages" tabs={[{ id: 'a', label: 'General' }, { id: 'b', label: 'Fields' }]} value="a" onChange={none} /></Item>
      <Item k="tabs.on" at=".tab-bar-tab:nth-child(1)" states={live}><TabBar label="Pages" tabs={[{ id: 'a', label: 'General' }, { id: 'b', label: 'Fields' }]} value="a" onChange={none} /></Item>
      <Item k="tabs.off" at=".tab-bar-tab:nth-child(2)" states="hover press"><TabBar label="Pages" tabs={[{ id: 'a', label: 'General' }, { id: 'b', label: 'Fields' }]} value="a" onChange={none} /></Item>
    </Row>
    <div style={{ width: 440, containerType: 'inline-size' }}>
      <Item k="choice_cards" w={440} at=".choice-cards" subs={{ on: '.choice-card:nth-child(1)', off: '.choice-card:nth-child(2)' }}><ChoiceCards label="Look" options={['a', 'b'].map((v, i) => ({ value: v, label: picks[i].label, preview: <div style={{ height: 60, background: 'var(--mail-bg)' }} /> }))} value="a" onChange={none} /></Item>
      {[['on', 1], ['off', 2]].map(([n, i]) => <React.Fragment key={n}>
        <Item k={`choice_card.${n}`} w={440} at={`.choice-card:nth-child(${i})`} states="hover press" subs={{ label: '.choice-card-button', icon: 'svg' }}><ChoiceCards label="Look" options={['a', 'b'].map((v, j) => ({ value: v, label: picks[j].label, preview: <div style={{ height: 60, background: 'var(--mail-bg)' }} /> }))} value="a" onChange={none} /></Item></React.Fragment>)}
    </div>
    <div className="settings-window" style={{ width: 460, height: 'auto', display: 'block', overflow: 'visible', borderRadius: 0 }}><div className="account-group-field">
      <Item k="chips" w={440} at=".typeahead-chips" subs={{ chip: '.typeahead-chip', remove: '.typeahead-chip button', field: 'input' }} states="focus"><TypeaheadChipsView label="Groups" value="" onChange={none} onPick={none} options={[]} placeholder="Add a group" chips={[{ key: '1', label: 'Work' }, { key: '2', label: 'Family' }]} /></Item>
      <Item k="pill_choice.off" w="max-content" states={live}><div className="account-group-cloud-pills" data-skip=""><button aria-pressed="false">Work<span>3</span></button></div></Item>
      <Item k="pill_choice.on" w="max-content" states={live}><div className="account-group-cloud-pills" data-skip=""><button aria-pressed="true">Work<span>3</span></button></div></Item>
    </div></div>
    <Row>
      <Item k="slider" w={W} at=".review-range" subs={{ track: '.react-aria-SliderTrack', fill: '.react-aria-SliderFill', knob: '.react-aria-SliderThumb' }} states="hover"><input type="range" min="0" max="100" value="40" className="w-full" aria-label="Width" onChange={none} /></Item>
      <Item k="slider.knob" w={W} at=".react-aria-SliderThumb" states="focus press"><input type="range" min="0" max="100" value="40" className="w-full" aria-label="Width" onChange={none} /></Item>
      <Item k="progress_bar.thin" w={W} subs={{ fill: 'div' }}><div role="progressbar" aria-valuenow={40} aria-valuemin={0} aria-valuemax={100} aria-label="Copying" className="mt-2 h-1.5 rounded-full bg-mail-border overflow-hidden" style={{ margin: 0 }}><div className="h-1.5 rounded-full bg-mail-accent transition-all" style={{ width: '40%' }} /></div></Item>
      <Item k="progress_bar.thick" w={W} subs={{ fill: 'div' }}><div role="progressbar" aria-valuenow={40} aria-valuemin={0} aria-valuemax={100} aria-label="Copying" className="h-2 rounded-full bg-mail-border overflow-hidden"><div className="h-2 rounded-full bg-mail-accent transition-all" style={{ width: '40%' }} /></div></Item>
      <Item k="progress_ring.known" subs={{ track: 'circle:nth-child(1)', arc: 'circle:nth-child(2)' }}><ProgressRing value={0.4} label="Download" /></Item>
      <Item k="progress_ring.unknown" subs={{ arc: 'circle:nth-child(2)' }}><ProgressRing label="Download" /></Item>
      <Item k="spinner"><Loader size={16} className="animate-spin text-mail-accent-text" /></Item>
      {[32, 36, 40].map(n => <Item key={n} k={`avatar.${n}`}><Avatar name="Ona" size={n} /></Item>)}
      <Item k="avatar.filled"><Avatar name="Ona" size={32} tint={false} /></Item>
      <Item k="avatar.account"><AccountAvatar className="sidebar-account-avatar" color="#8b5cf6" initial="O" /></Item>
      <Item k="badge.unread"><span className="sidebar-unread-count" style={{ display: 'inline-block' }}>12</span></Item>
      <Item k="badge.count"><span className="flex-shrink-0 min-w-[20px] h-5 px-1.5 bg-mail-text-muted/15 rounded-full text-mail-text-muted text-xs font-medium flex items-center justify-center">3</span></Item>
      <Item k="badge.small"><span className="flex-shrink-0 min-w-[16px] h-4 px-1 bg-mail-text-muted/15 rounded-full text-mail-text-muted text-[10px] font-medium flex items-center justify-center">3</span></Item>
      <Item k="badge.tag"><span className="flex-none px-1.5 rounded-full border border-mail-border-strong text-[10.5px] leading-4 font-semibold text-mail-text-muted" style={{ display: 'block' }}>Advanced</span></Item>
      <Item k="badge.accent"><span className="self-center inline-flex items-center gap-1 px-1.5 py-px rounded-full border border-mail-accent/40 bg-mail-accent-tint text-mail-accent-text text-[11px] font-semibold">Premium</span></Item>
      <div className="sidebar-collapsed-rail" style={{ position: 'relative', width: 40, height: 20 }}><div data-k="badge.rail"><span className="sidebar-rail-count">12</span></div></div>
      <Item k="key_hint.lesson"><kbd className="min-w-[24px] h-6 px-1.5 inline-flex items-center justify-center text-xs font-mono font-medium text-mail-text bg-mail-surface border border-mail-border rounded-md">J</kbd></Item>
      <div style={{ fontSize: 12 }}><div data-k="key_hint.reader"><kbd className="reader-key" style={{ display: 'block', textAlign: 'center' }}>J</kbd></div></div>
      <Item k="link" states="hover focus"><a href="#x" className="text-mail-accent-text hover:underline">Learn more</a></Item>
      <Item k="link.small" states="hover"><Button variant="link" size="xs">Learn more</Button></Item>
    </Row>
    <div className="settings-form" style={{ maxWidth: 'none', padding: 0, width: 800 }}>
      {[['plain', ''], ['help', 'Mail opens at once, even without a network.']].map(([n, d]) =>
        <Item key={n} k={`setting_row.${n}`} subs={{ copy: '.setting-row-copy', label: '.text-sm', help: 'p', control: '.setting-row-control' }}><SettingRow label="Keep mail on this computer" description={d || undefined}><ToggleSwitch active label="Keep" onClick={none} /></SettingRow></Item>)}
      <Item k="setting_row.choice" subs={{ copy: '.setting-row-copy', control: '.setting-row-control', label: '.text-sm' }}><SettingRow label="Check for new mail" description="Mail opens at once, even without a network, and every copy stays on this computer until you say so."><select value="5" onChange={none}><option value="5">Every 5 minutes</option></select></SettingRow></Item>
      <Item k="setting_row.switch" subs={{ label: '.font-medium', help: '.text-xs', control: '.toggle-switch' }}><div className="flex items-center justify-between"><div><div className="text-sm font-medium text-mail-text">Check links</div><div className="text-xs text-mail-text-muted mt-0.5">Warns when a link leads somewhere else.</div></div><ToggleSwitch label="Check links" active onClick={none} /></div></Item>
      <Item k="section" subs={{ heading: 'h4', icon: 'h4 svg', body: 'h4 + div' }}><SettingsCard icon={Shield} title="Security" headingClassName="mb-5"><div>Body</div></SettingsCard></Item>
      <Item k="section.editor" subs={{ heading: 'h3', help: 'p' }}><SettingsSection title="Conditions" description="What a mail must have."><div /></SettingsSection></Item>
      <Item k="section.group" at="h4"><div className="settings-preference-group"><h4>Text</h4></div></Item>
      <Item k="section.nav"><div className="settings-nav-heading">Mail</div></Item>
    </div>
  </div>;
}
createRoot(document.getElementById('root')).render(<Gallery />);
