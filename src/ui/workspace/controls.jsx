import { Notice } from '../../ui/aria/Notice';
import { CopyFields, ResponsiveNavigation } from './ResponsiveNavigation';
import { ToggleSwitch } from '../../ui/aria/sharedControls';
import { useSettingsStore } from '../../stores/settingsStore';
import { applyAppFont, normalizeTextScale } from '../../utils/appFont';
import * as baseline from '../../components/ui/primitives.js?baseline';
import { Popover } from '../../ui/aria/Popover';
import { MailGrid, MailSample, EditButton } from './MailGrid';
import React from 'react';
import { Check, ChevronDown, ListTree, MessageSquare, MessagesSquare } from 'lucide-react';
import {
  Button,
  GridList,
  GridListItem,
  Checkbox,
  ComboBox,
  Input,
  ListBox,
  ListBoxItem,
  Select,
  ToggleButton,
  ToggleButtonGroup,
  Toolbar,
} from 'react-aria-components';
import '../../ui/aria/review.css';

const original = new URLSearchParams(location.search).get('controls') === 'original';
document.documentElement.dataset.controls = original ? 'original' : 'aria';

// The desktop entry point delegates zoom to the native webview. Keep the
// approval header at browser scale and zoom the workspace in this build.
export function ReviewPicker({ label, originalLabel }) {
  const font = useSettingsStore((s) => s.appFont);
  const scale = useSettingsStore((s) => s.textScale);
  React.useLayoutEffect(() => {
    if (original) return;
    const root = document.documentElement;
    const previous = root.style.getPropertyValue('--app-font');
    applyAppFont(font);
    return () => root.style.setProperty('--app-font', previous);
  }, [font]);
  React.useLayoutEffect(() => {
    if (original) return;
    const root = document.documentElement;
    root.style.setProperty('--review-zoom', String(normalizeTextScale(scale)));
    return () => root.style.removeProperty('--review-zoom');
  }, [scale]);
  const active = original ? 'original' : 'aria';
  return (
    <ToggleButtonGroup
      className="review-picker"
      aria-label={label}
      selectionMode="single"
      disallowEmptySelection
      selectedKeys={[active]}
      onSelectionChange={(keys) => {
        const [next] = keys;
        if (!next || next === active) return;
        const url = new URL(location.href);
        url.searchParams.set('controls', next);
        location.assign(url);
      }}
    >
      <ToggleButton id="original">{originalLabel}</ToggleButton>
      <ToggleButton id="aria">{'React Aria'}</ToggleButton>
    </ToggleButtonGroup>
  );
}

export const ControlToolbar = original ? 'div' : Toolbar;
export const ControlToggle = original
  ? 'button'
  : function ControlToggle({ 'aria-pressed': selected, onClick, title, ...props }) {
      return (
        <ToggleButton
          {...props}
          aria-label={props['aria-label'] || title}
          isSelected={selected}
          onPress={onClick}
        />
      );
    };

export const SettingsSwitch = original ? null : ToggleSwitch;

function Picker({ label, value, options, onChange, className, children }) {
  return (
    <Select aria-label={label} selectedKey={value} onSelectionChange={onChange} className={className}>
      {children}
      <Popover className="review-popover" placement="bottom start">
        <ListBox>
          {options.map(({ id, text, lang }) => (
            <ListBoxItem key={id} id={id} textValue={text}>
              {({ isSelected }) => (
                <>
                  <span lang={lang}>{text}</span>
                  {isSelected && <Check size={14} />}
                </>
              )}
            </ListBoxItem>
          ))}
        </ListBox>
      </Popover>
    </Select>
  );
}

export const LanguagePicker = original
  ? null
  : function LanguagePicker({ label, locale, options, onChange }) {
      return (
        <Picker
          label={label}
          value={locale}
          onChange={onChange}
          options={options.map(({ code, native }) => ({ id: code, text: native, lang: code }))}
        >
          <Button className="review-language">
            {locale.slice(0, 2).toUpperCase()} <ChevronDown size={13} />
          </Button>
        </Picker>
      );
    };

// Each thread mode's glyph, so the button says which one is on where its name is cut short.
// Two bubbles: conversations; a tree: conversations that unfold; one bubble: single messages.
const THREAD_MODE_ICON = { grouped: MessagesSquare, expandable: ListTree, flat: MessageSquare };

export const ThreadPicker = original
  ? null
  : function ThreadPicker({ label, value, options, onChange }) {
      const Icon = THREAD_MODE_ICON[value] || MessagesSquare;
      return (
        <Picker
          label={label}
          value={value}
          onChange={onChange}
          options={options}
          className="mail-thread-select review-threads"
        >
          <Button data-testid="thread-mode-toggle" data-thread-mode={value} title={label}>
            <Icon className="thread-picker-icon" size={16} aria-hidden />
            <span>{options.find((item) => item.id === value)?.text}</span>
            <ChevronDown size={13} />
          </Button>
        </Picker>
      );
    };

export const RowCheckbox = original
  ? null
  : function RowCheckbox({ checked, label, onToggle }) {
      // React Aria supplies the checked value, while range selection additionally
      // needs the modifier from the initiating press (before label activation).
      const shift = React.useRef(false);
      const rememberShift = (e) => {
        shift.current = e.shiftKey;
      };
      return (
        <div
          className="row-gutter-check"
          onPointerDownCapture={rememberShift}
          onKeyDownCapture={rememberShift}
          onClick={(e) => e.stopPropagation()}
        >
          <Checkbox
            className="review-check"
            aria-label={label}
            isSelected={checked}
            onChange={() => {
              onToggle({ shiftKey: shift.current });
              shift.current = false;
            }}
          >
            {checked && <Check size={13} strokeWidth={3} />}
          </Checkbox>
        </div>
      );
    };

export const EditMessages = original ? null : EditButton;
export const ReviewMailList = original ? null : MailGrid;
export const ReviewMailSample = original ? null : MailSample;

export const SearchableChoice = original
  ? null
  : function SearchableChoice({ label, value, options, placeholder, onChange, create }) {
      const key = String(value ?? '');
      const choices = options.filter((o) => String(o.value) !== '');
      if (key && !choices.some((o) => String(o.value) === key)) choices.push({ value: key, label: key });
      return (
        <ComboBox
          className="review-combo"
          aria-label={label}
          selectedKey={key || null}
          allowsCustomValue={!!create}
          menuTrigger="focus"
          onSelectionChange={(next) => {
            if (next !== null) onChange(next);
          }}
          onBlur={(event) => {
            const text = event.target.value?.trim();
            if (text === '') onChange('');
            else if (create && text && !choices.some((o) => o.label === text)) onChange(text);
          }}
        >
          <Input placeholder={placeholder} />
          <Button aria-label={label}>
            <ChevronDown size={14} />
          </Button>
          <Popover className="review-popover">
            <ListBox>
              {choices.map((option) => (
                <ListBoxItem
                  key={option.value}
                  id={String(option.value)}
                  textValue={String(option.label)}
                >
                  {option.label}
                </ListBoxItem>
              ))}
            </ListBox>
          </Popover>
        </ComboBox>
      );
    };

export { FolderCollection, SenderCollection, AttachmentDrop, Timeline } from './Lists';
export { SearchControls } from './Search';
export { ActionOrder, QueryDrop } from './Drag';
export const ExplorerCollection = original ? 'div' : GridList;
export const ExplorerRow = original ? 'div' : ListItem;
export const ChatList = original ? baseline.ChatList : GridList;
export const ChatItem = original ? baseline.ChatItem : GridListItem;

export const WorkspaceNavigation = ResponsiveNavigation;

export const ReviewNotice = original ? null : Notice;
export const RecipientCopies = original ? null : CopyFields;
export { FilterSheet } from "./ResponsiveNavigation";
export { OperatorSheet, PanelSheet } from './ResponsiveNavigation';
import { GroupCell as Summary } from './GroupCell';
import { ListItem } from '../aria/IOSListItem';
export const GroupCell = original ? null : Summary;
import { useNarrow } from './useNarrow';
export const useCompactReview = original ? () => false : useNarrow;
