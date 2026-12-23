import React, { useState } from 'react';
import {
  Button,
  Dialog,
  DialogTrigger,
  Header,
  ListBox,
  ListBoxItem,
  ListBoxSection,
  SearchField,
  Input,
} from 'react-aria-components';
import { Check, ChevronDown, Search } from 'lucide-react';
import { AccountAvatar } from '../../components/ui/AccountAvatar';
import { Popover } from './Popover';
import './sender.css';
import { firstLetter } from '../../utils/firstLetter';

function Identity({ sender }) {
  const { name, address, image, color, initial } = sender;
  const title = name || address.split('@')[0];
  return (
    <>
      <AccountAvatar
        aria-hidden
        className="sender-icon"
        image={image}
        color={color}
        initial={initial || firstLetter(title)}
      />
      <span className="sender-copy">
        <strong dir="auto">{title}</strong>
        <span dir="auto">{address}</span>
      </span>
    </>
  );
}

// The options in their account groups, in order: `[{ name, options }]`, the ungrouped ones
// (`group` null) under no name. One section when no option has a group.
function groupOptions(options) {
  const sections = [];
  const byName = new Map();
  for (const o of options) {
    const name = o.group ?? null;
    if (!byName.has(name)) {
      byName.set(name, { name, options: [] });
      sections.push(byName.get(name));
    }
    byName.get(name).options.push(o);
  }
  return sections;
}

export function SenderPicker({
  options,
  value,
  onChange,
  ariaLabel,
  testId,
  footer,
  disabled,
  onOpen,
}) {
  const [query, setQuery] = useState('');
  const current = options.find((o) => o.value === value) || {
    address: value.slice(value.indexOf(' ') + 1),
  };
  const matches = options.filter((o) =>
    (o.name + ' ' + o.address).toLowerCase().includes(query.trim().toLowerCase()),
  );
  const renderOption = (o, close) => (
    <ListBoxItem
      key={o.value}
      id={o.value}
      textValue={[o.name, o.address].join(' ')}
      isDisabled={o.locked}
      className="sender-option"
      onAction={o.value === value ? close : undefined}
    >
      <Identity sender={o} />
      {o.value === value && <Check size={17} />}
    </ListBoxItem>
  );
  return (
    <DialogTrigger
      onOpenChange={(open) => {
        setQuery('');
        if (open) onOpen?.();
      }}
    >
      <Button
        className="sender-trigger"
        data-testid={testId}
        data-value={value}
        aria-label={[ariaLabel, current.name, current.address].filter(Boolean).join(', ')}
        isDisabled={disabled}
      >
        <Identity sender={current} />
        <ChevronDown size={16} />
      </Button>
      <Popover className="sender-panel" placement="bottom start">
        <Dialog aria-label={ariaLabel}>
          {({ close }) => (
            <>
              {options.length > 5 && (
                <SearchField aria-label={ariaLabel} value={query} onChange={setQuery}>
                  <Search size={16} />
                  <Input placeholder={ariaLabel} />
                </SearchField>
              )}
              <ListBox
                aria-label={ariaLabel}
                selectionMode="single"
                selectedKeys={[value]}
                disallowEmptySelection
                onSelectionChange={(keys) => {
                  const key = [...keys][0];
                  if (key) {
                    close();
                    onChange(key);
                  }
                }}
              >
                {groupOptions(matches).map((section) =>
                  section.name == null ? (
                    section.options.map((o) => renderOption(o, close))
                  ) : (
                    <ListBoxSection key={'group:' + section.name} id={'group:' + section.name}
                      className="sender-group" aria-label={section.name}>
                      <Header className="sender-group-name" dir="auto">{section.name}</Header>
                      {section.options.map((o) => renderOption(o, close))}
                    </ListBoxSection>
                  ),
                )}
              </ListBox>
              {footer && (
                <Button
                  className="sender-add"
                  data-testid={footer.testId}
                  onPress={() => {
                    close();
                    footer.onClick();
                  }}
                >
                  {footer.icon}
                  {footer.label}
                </Button>
              )}
            </>
          )}
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}
