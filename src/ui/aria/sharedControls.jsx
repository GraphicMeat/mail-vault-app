// Store-independent controls used by both approval builds.
import { useHorizontalStrip } from './useHorizontalStrip';
import React, { Children, useImperativeHandle, useEffect, useRef } from 'react';
import {
  Group,
  Radio,
  RadioGroup,
  Switch,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  ToggleButton,
  ToggleButtonGroup,
} from 'react-aria-components';
import { SettingsDrilldown } from '../../components/ui/SettingsDrilldown';
import { SettingsNavIcon } from '../../components/ui/SettingsNavIcon';
import { Button } from 'react-aria-components';
import { Check, ChevronRight, Palette, Type, Monitor, PanelLeft, List, BookOpen, Calendar, Zap,
  Bell, Keyboard, Globe, Users, Smartphone, User, AtSign, Cable, SlidersHorizontal, Clock, HardDrive, ArrowLeftRight } from 'lucide-react';
import './sharedControls.css';
import * as tabBase from '../../components/ui/SettingsTabs.jsx?baseline';
import * as choiceBase from '../../components/ui/SegmentedChoice.jsx?baseline';
import * as cardBase from '../../components/ui/ChoiceCards.jsx?baseline';
import * as fieldBase from '../../components/ui/SettingsForm.jsx?baseline';

export { choiceFromKey } from '../../components/ui/SegmentedChoice.jsx?baseline';
export {
  SettingsCard,
  SettingsSection,
  SettingsPageLayout,
  SettingsField,
} from '../../components/ui/SettingsForm.jsx?baseline';
const original = new URLSearchParams(location.search).get('controls') === 'original';
export function ToggleSwitch({ active, label, onClick, disabled, testId }) {
  return (
    <Switch
      isSelected={active}
      isDisabled={disabled}
      onChange={disabled ? undefined : () => onClick?.()}
      aria-label={label}
      data-testid={testId}
      className="toggle-switch"
    />
  );
}

function Strip({ tabs, label, barRef, highlight, testId }) {
  const ref = useHorizontalStrip();
  useImperativeHandle(barRef, () => ref.current);
  return (
    <TabList
      className="tab-bar"
      ref={ref}
      aria-label={label}
      data-testid={testId}
      data-highlight={highlight || undefined}
    >
      {tabs.map((tab) => (
        <Tab
          id={tab.id}
          key={tab.id}
          data-testid={tab.testId}
          className="tab-bar-tab"
          isDisabled={tab.disabled}
        >
          {tab.label}
        </Tab>
      ))}
    </TabList>
  );
}
export const TabBar = original
  ? tabBase.TabBar
  : function TabBar({ value, onChange, className = '', ...props }) {
      return (
        <Tabs
          className={'tab-bar-row ' + className}
          selectedKey={value}
          onSelectionChange={onChange}
        >
          <Strip {...props} />
        </Tabs>
      );
    };
const sectionIcons = {
  colors: Palette, text: Type, window: Monitor, sidebar: PanelLeft, 'message-list': List,
  reading: BookOpen, 'date-time': Calendar, 'quick-actions': Zap, notifications: Bell,
  shortcuts: Keyboard, language: Globe, accounts: User, groups: Users, devices: Smartphone,
  profile: User, aliases: AtSign, connection: Cable, schedule: Clock, abd: HardDrive, restore: ArrowLeftRight,
};
const sectionColors = ['appearance', 'accounts', 'views', 'templates', 'language', 'backup', 'ai-providers', 'auto-tags'];

function SectionPage({ navigation, tabs, label, value, onChange, children }) {
  const { depth, level, setSectionTitle, push } = navigation;
  const selected = tabs.find(tab => tab.id === value);
  const title = selected?.label;
  React.useLayoutEffect(() => {
    if (depth === level + 1) setSectionTitle(title);
  }, [depth, level, title, setSectionTitle]);

  if (depth <= level) return (
    <Group aria-label={label} className="settings-row-group settings-submenu">
      {tabs.map((tab, index) => (
        <Button key={tab.id} className="settings-nav-item" isDisabled={tab.disabled}
          data-testid={tab.testId} onPress={() => { onChange(tab.id); push(); }}>
          <SettingsNavIcon id={sectionColors[index % sectionColors.length]} icon={sectionIcons[tab.id] || SlidersHorizontal} />
          <span className="settings-nav-label">{tab.label}</span>
          <ChevronRight size={17} aria-hidden="true" />
        </Button>
      ))}
    </Group>
  );
  return (
    <SettingsDrilldown.Provider value={{ ...navigation, level: level + 1 }}>
      <div className="settings-tabbed-page">
        <Group aria-label={title} className="settings-form space-y-6 settings-section-body">
          {children}
        </Group>
      </div>
    </SettingsDrilldown.Provider>
  );
}

export const SettingsTabs = original
  ? tabBase.SettingsTabs
  : function SettingsTabs({ value, onChange, children, ...props }) {
      const navigation = React.useContext(SettingsDrilldown);
      const root = useRef(null);
      useEffect(() => {
        if (!root.current?.parentElement?.closest('.settings-tabbed-page')) {
          const panel = root.current?.closest('.settings-content');
          if (panel) panel.scrollTop = 0;
        }
      }, [value]);
      if (navigation) return (
        <SectionPage navigation={navigation} value={value} onChange={onChange} {...props}>
          {children}
        </SectionPage>
      );
      return (
        <Tabs
          ref={root}
          className="settings-tabbed-page"
          selectedKey={value}
          onSelectionChange={onChange}
        >
          <Group className="tab-bar-row">
            <Strip {...props} />
          </Group>
          <TabPanel id={value} className="settings-form space-y-6">
            {children}
          </TabPanel>
        </Tabs>
      );
    };

function Choices({
  label,
  options,
  value,
  onChange,
  className = '',
  cards = false,
  pressed = false,
}) {
  const strip = useHorizontalStrip();
  const id = options.findIndex((item) => item.value === value);
  const rootClass = (cards ? 'choice-cards' : 'segmented-choice') + ' ' + className;
  const items = options.map((option, i) => {
    const text = (
      <>
        {option.label}
        {cards && <Check size={14} aria-hidden />}
      </>
    );
    const props = {
      className: cards ? 'choice-card-button' : 'review-choice',
      isDisabled: option.disabled,
    };
    const control = pressed ? (
      <ToggleButton {...props} id={String(i)}>
        {text}
      </ToggleButton>
    ) : (
      <Radio {...props} value={String(i)}>
        {text}
      </Radio>
    );
    return cards ? (
      <Group className="choice-card" key={i} data-selected={id === i || undefined}>
        {option.preview}
        {control}
      </Group>
    ) : (
      <React.Fragment key={i}>{control}</React.Fragment>
    );
  });
  return pressed ? (
    <ToggleButtonGroup
      ref={cards ? undefined : strip}
      aria-label={label}
      className={rootClass}
      selectionMode="single"
      disallowEmptySelection
      selectedKeys={id < 0 ? [] : [String(id)]}
      onSelectionChange={(keys) => {
        const [key] = keys;
        if (key != null) onChange(options[key].value);
      }}
    >
      {items}
    </ToggleButtonGroup>
  ) : (
    <RadioGroup
      ref={cards ? undefined : strip}
      orientation="horizontal"
      className={rootClass}
      aria-label={label}
      value={String(id)}
      onChange={(i) => onChange(options[i].value)}
    >
      {items}
    </RadioGroup>
  );
}
export const SegmentedChoice = original ? choiceBase.SegmentedChoice : Choices;
export const SegmentedControl = original
  ? fieldBase.SegmentedControl
  : (props) => <Choices {...props} className="settings-segmented" />;
export const ChoiceCards = original
  ? cardBase.ChoiceCards
  : (props) => <Choices {...props} cards />;

export const segments = original
  ? 'div'
  : function Segments({ children, role, ...props }) {
      const items = Children.toArray(children);
      const selected = items.findIndex((i) => i.props['aria-pressed']);
      return (
        <ToggleButtonGroup
          {...props}
          data-review-segments=""
          aria-label={props['aria-label'] || props['data-testid']}
          selectionMode="single"
          disallowEmptySelection
          selectedKeys={selected < 0 ? [] : [String(selected)]}
          onSelectionChange={(keys) => {
            const [key] = keys;
            if (key != null) items[key].props.onClick();
          }}
        >
          {items.map(({ props: { onClick, disabled, 'aria-pressed': pressed, ...item } }, i) => (
            <ToggleButton key={i} id={String(i)} {...item} isDisabled={disabled} />
          ))}
        </ToggleButtonGroup>
      );
    };
