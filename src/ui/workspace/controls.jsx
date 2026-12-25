import { Notice } from '../../ui/aria/Notice';
import { CopyFields, ResponsiveNavigation } from './ResponsiveNavigation';
import { ToggleSwitch } from '../../ui/aria/sharedControls';
import { useSettingsStore } from '../../stores/settingsStore';
import { applyAppFont, normalizeTextScale } from '../../utils/appFont';
import { Popover } from '../../ui/aria/Popover';
import { PickerInput } from './screens';
import { MailGrid, MailSample, EditButton } from './MailGrid';
import React from 'react';
import { Check, ChevronDown } from 'lucide-react';
import {
  Button,
  GridList,
  GridListItem,
  Checkbox,
  ComboBox,
  ListBox,
  ListBoxItem,
  Select,
  ToggleButton,
  Toolbar,
} from 'react-aria-components';
import '../../ui/aria/review.css';

document.documentElement.dataset.controls = 'aria';

// The desktop entry point delegates zoom to the native webview. The demo keeps its
// header at browser scale and zooms the workspace instead.
export function WorkspaceZoom() {
  const font = useSettingsStore((s) => s.appFont);
  const scale = useSettingsStore((s) => s.textScale);
  React.useLayoutEffect(() => {
    const root = document.documentElement;
    const previous = root.style.getPropertyValue('--app-font');
    applyAppFont(font);
    return () => root.style.setProperty('--app-font', previous);
  }, [font]);
  React.useLayoutEffect(() => {
    const root = document.documentElement;
    root.style.setProperty('--review-zoom', String(normalizeTextScale(scale)));
    return () => root.style.removeProperty('--review-zoom');
  }, [scale]);
  return null;
}

export const ControlToolbar = Toolbar;
export const ControlToggle = function ControlToggle({ 'aria-pressed': selected, onClick, title, ...props }) {
      return (
        <ToggleButton
          {...props}
          aria-label={props['aria-label'] || title}
          isSelected={selected}
          onPress={onClick}
        />
      );
    };

export const SettingsSwitch = ToggleSwitch;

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

export const LanguagePicker = function LanguagePicker({ label, locale, options, onChange }) {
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

export const RowCheckbox = function RowCheckbox({ checked, label, onToggle }) {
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

export const EditMessages = EditButton;
export const ReviewMailList = MailGrid;
export const ReviewMailSample = MailSample;

export const SearchableChoice = function SearchableChoice({ label, value, options, placeholder, onChange, create }) {
      const key = String(value ?? '');
      const choices = options.filter((o) => String(o.value) !== '');
      if (key && !choices.some((o) => String(o.value) === key)) choices.push({ value: key, label: key });
      // React Aria looks a just-typed value up before its option exists and empties the field; the
      // next blur would then drop the value.
      const shown = String(choices.find((o) => String(o.value) === key)?.label ?? '');
      const [text, setText] = React.useState(shown);
      React.useEffect(() => setText(shown), [shown]);
      return (
        <ComboBox
          inputValue={text}
          onInputChange={setText}
          className="review-combo"
          aria-label={label}
          selectedKey={key || null}
          allowsCustomValue={!!create}
          // Opened before its choices arrive (tags come from the daemon), it stays open and shows
          // them when they do. React Aria would drop the click and never open.
          allowsEmptyCollection={!choices.length}
          menuTrigger={import.meta.env.ARIA_PHONE ? 'input' : 'focus'}
          onSelectionChange={(next) => {
            if (next !== null) onChange(next);
          }}
          onBlur={(event) => {
            const text = event.target.value?.trim();
            if (text === '') onChange('');
            else if (create && text) {
              const next = String(choices.find((o) => String(o.label) === text)?.value ?? text);
              if (next !== key) onChange(next);
            }
          }}
        >
          <PickerInput placeholder={placeholder} autoCapitalize="none" />
          <Button aria-label={label}>
            <ChevronDown size={14} />
          </Button>
          <Popover className="review-popover" style={choices.length ? undefined : { display: 'none' }}>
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
export const ExplorerCollection = GridList;
export const ExplorerRow = ListItem;
export const ChatList = GridList;
export const ChatItem = GridListItem;

export const WorkspaceNavigation = ResponsiveNavigation;

export const ReviewNotice = Notice;
export const RecipientCopies = CopyFields;
export { FilterSheet } from "./ResponsiveNavigation";
export { OperatorSheet, PanelSheet } from './ResponsiveNavigation';
import { GroupCell as Summary } from './GroupCell';
import { ListItem } from '../aria/IOSListItem';
export const GroupCell = Summary;
import { useNarrow } from './useNarrow';
export const useCompactReview = useNarrow;
