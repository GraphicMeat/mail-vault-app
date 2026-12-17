import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Button,
  Dialog,
  Form,
  Heading,
  Input,
  Label,
  ListBox,
  ListBoxItem,
  Menu,
  MenuItem,
  MenuTrigger,
  Modal,
  ModalOverlay,
  Popover,
  SearchField,
  TextArea,
  TextField,
  ToggleButton,
  Toolbar,
} from 'react-aria-components';
import {
  Archive,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  FileEdit,
  Forward,
  Inbox,
  Mail,
  MailOpen,
  Menu as Bars,
  MoreHorizontal,
  Mountain,
  Pencil,
  Reply,
  Search,
  Send,
  SlidersHorizontal,
  Star,
  Trash2,
  X,
  Check,
  HardDrive,
  Copy,
  RotateCcw,
} from 'lucide-react';
import logo from '../../src/assets/mailvault-icon-purple.png';
import '../../src/styles/fonts.css';
import './style.css';
import Alps from './Alps';

const folders = { Inbox, Starred: Star, Sent: Send, Drafts: FileEdit, Archive, Trash: Trash2 };
const labels = { Work: '#a78bfa', Personal: '#f49988', Travel: '#59c7ad' };
const seed = [
  [
    'Fieldwork',
    'A weekend in the Dolomites',
    '10:42 AM',
    'Travel',
    'The best part of the trip came before breakfast. At six, we had the trail to ourselves, and the first light was just reaching the peaks above Lago di Braies.',
    'hello@fieldwork.example',
  ],
  [
    'Olivia Chen',
    'Design review — final round',
    '10:18 AM',
    'Work',
    'I’ve added a few notes to the latest frames. Could you take a look at the new navigation before our review this afternoon?',
  ],
  [
    'Lucas Meyer',
    'Re: Dinner on Friday',
    '9:56 AM',
    'Personal',
    'Friday works for me! I booked a table for four at the little Italian place by the river. See you there at seven.',
  ],
  [
    'Linear',
    'Your weekly project update',
    '9:12 AM',
    'Work',
    'The team closed 14 issues this week. The desktop release is on track for Thursday.',
  ],
  [
    'Amelia Brooks',
    'Photos from the coast',
    '8:45 AM',
    'Travel',
    'Finally got the film back from our trip. The lighthouse looks even better than I remember. I’ll bring the prints on Sunday.',
  ],
  [
    'James Park',
    'Q4 planning notes',
    'Yesterday',
    'Work',
    'Here’s a quick recap of yesterday’s planning session. We agreed to focus on onboarding and offline search.',
  ],
  [
    'Studio North',
    'Invoice for November',
    'Yesterday',
    'Work',
    'Thanks for working with us this month. Your November payment has been received.',
  ],
  [
    'Nora Davis',
    'Book club picks',
    'Yesterday',
    'Personal',
    'We narrowed it down to two novels. Which one would you like to read first?',
  ],
  [
    'Daniel Kim',
    'Winter train schedule',
    'Monday',
    'Travel',
    'The early train leaves at 7:25 and gets us there just before lunch. Shall we book it?',
  ],
  ['Mia Reed', 'Sunday brunch', 'Sunday', 'Personal', 'Let’s meet at the bakery around eleven.'],
].map(([name, subject, time, label, body, email], id) => ({
  id,
  name,
  subject,
  time,
  label,
  body,
  email: email || name.toLowerCase().replace(' ', '.') + '@example.com',
  unread: [1, 2, 4, 6].includes(id),
  star: [2, 5].includes(id),
  folder: 'Inbox',
}));
const colors = ['#604d96', '#35605d', '#85503d', '#484885', '#714464', '#365478'];
const filters = ['All messages', 'Unread', 'Starred'];
function Avatar({ mail }) {
  return (
    <span aria-hidden className="avatar" style={{ background: colors[mail.id % colors.length] }}>
      {mail.id === 0 ? (
        <Mountain size={21} />
      ) : (
        mail.name
          .split(' ')
          .map((word) => word[0])
          .join('')
          .slice(0, 2)
      )}
    </span>
  );
}
function Action({ name, icon: Icon, ...props }) {
  return (
    <Button aria-label={name} title={name} {...props}>
      <Icon />
    </Button>
  );
}
function Composer({ draft, close, save }) {
  return (
    <ModalOverlay
      isOpen
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Modal>
        <Dialog aria-label="Compose message">
          <header>
            <Heading slot="title">New message</Heading>
            <Action name="Discard" icon={X} onPress={close} />
          </header>
          <Form
            onSubmit={(event) => {
              event.preventDefault();
              save(
                Object.fromEntries(new FormData(event.currentTarget)),
                event.nativeEvent.submitter.value,
              );
            }}
          >
            <TextField name="email" type="email" defaultValue={draft.email} isRequired>
              <Label>To</Label>
              <Input />
            </TextField>
            <TextField name="subject" defaultValue={draft.subject}>
              <Label>Subject</Label>
              <Input />
            </TextField>
            <TextField name="body" defaultValue={draft.body} aria-label="Message">
              <TextArea placeholder="Write a message…" />
            </TextField>
            <footer>
              <Button type="submit" value="Sent" className="primary">
                <Send />
                Simulate send
              </Button>
              <Button type="submit" value="Drafts">
                Save draft
              </Button>
            </footer>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
function Demo() {
  const [messages, setMessages] = useState(seed);
  const [folder, setFolder] = useState('Inbox');
  const [filter, setFilter] = useState(filters[0]);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const [draft, setDraft] = useState(null);
  const [screen, setScreen] = useState('list');
  const [notice, setNotice] = useState('');
  React.useEffect(() => {
    const wide = window.matchMedia('(min-width:1001px)');
    function resetNavigation() {
      if (wide.matches) setScreen((previous) => (previous === 'nav' ? 'list' : previous));
    }
    wide.addEventListener('change', resetNavigation);
    return () => wide.removeEventListener('change', resetNavigation);
  }, []);
  function matches(m, key) {
    if (key === 'Starred') return m.star && m.folder !== 'Trash';
    if (key in labels) return m.label === key && m.folder !== 'Trash';
    return m.folder === key;
  }
  const visible = messages.filter(
    (m) =>
      matches(m, folder) &&
      (filter === filters[0] || (filter === 'Unread' ? m.unread : m.star)) &&
      [m.name, m.email, m.subject, m.body].join(' ').toLowerCase().includes(query.trim().toLowerCase()),
  );
  const mail = visible.find((m) => m.id === selected) || visible[0];
  const index = visible.indexOf(mail);
  function patch(changes) {
    setMessages((old) => old.map((m) => (m.id === mail.id ? { ...m, ...changes } : m)));
  }
  function move(target) {
    patch({ folder: target });
    setSelected((visible[index + 1] || visible[index - 1])?.id);
    setScreen('list');
    setNotice('Moved to ' + target);
  }
  function openMessage(id) {
    setSelected(id);
    if (filter !== 'Unread')
      setMessages((old) => old.map((m) => (m.id === id ? { ...m, unread: false } : m)));
    setScreen('reader');
    setNotice('');
  }
  function navigate(key) {
    setFolder(key);
    setQuery('');
    setFilter(filters[0]);
    setSelected(null);
    setScreen('list');
    setNotice('');
  }
  function save(fields, target) {
    const next = {
      ...fields,
      id: draft.id ?? Date.now(),
      subject: fields.subject || '(No subject)',
      folder: target,
      name: 'To ' + fields.email,
      time: 'Now',
    };
    setMessages((old) => [next, ...old.filter((m) => m.id !== next.id)]);
    setDraft(null);
    navigate(target);
    setNotice(
      target === 'Sent' ? 'Simulated send · No email left this demo' : 'Draft saved for this session',
    );
  }
  function navigation(group, name) {
    return (
      <ListBox
        aria-label={name}
        selectionMode="single"
        selectionBehavior="replace"
        disallowEmptySelection
        selectedKeys={folder in group ? [folder] : []}
        onSelectionChange={(keys) => navigate([...keys][0])}
      >
        {Object.entries(group).map(([key, Icon]) => {
          const count = messages.filter(
            (m) => matches(m, key) && (key === 'Inbox' ? m.unread : true),
          ).length;
          return (
            <ListBoxItem key={key} id={key} textValue={key} onPress={() => setScreen('list')}>
              {group === labels ? <i style={{ background: Icon }} /> : <Icon />}
              {key}
              {!!count && <small>{count}</small>}
            </ListBoxItem>
          );
        })}
      </ListBox>
    );
  }
  return (
    <main data-screen={screen}>
      <aside>
        <header>
          <img src={logo} alt="" />
          MailVault
          <Action
            className="mobile"
            name="Back to messages"
            icon={X}
            onPress={() => setScreen('list')}
          />
        </header>
        <Button className="primary" onPress={() => setDraft({})}>
          <Pencil />
          Compose
        </Button>
        <h3>Mailboxes</h3>
        {navigation(folders, 'Mailboxes')}
        <h3>Labels</h3>
        {navigation(labels, 'Labels')}
        <footer>
          <span className="avatar">AM</span>
          <div>
            Alex Morgan<small>alex@example.com</small>
          </div>
        </footer>
      </aside>
      <section className="messages" inert={screen === 'nav' ? '' : undefined}>
        <header>
          <Action className="mobile" name="Mailboxes" icon={Bars} onPress={() => setScreen('nav')} />
          <h1>{folder}</h1>
          <span className="count">{visible.length}</span>
          <MenuTrigger>
            <Button aria-label="Filter messages" className="filter">
              {filter !== filters[0] && filter}
              <SlidersHorizontal />
            </Button>
            <Popover>
              <Menu
                aria-label="Filter messages"
                selectionMode="single"
                selectedKeys={[filter]}
                onAction={setFilter}
              >
                {filters.map((key) => (
                  <MenuItem key={key} id={key}>
                    {key}
                    {key === filter && <Check />}
                  </MenuItem>
                ))}
              </Menu>
            </Popover>
          </MenuTrigger>
        </header>
        <SearchField aria-label="Search mail" value={query} onChange={setQuery}>
          <Search />
          <Input placeholder="Search mail" />
          <Action name="Clear search" icon={X} />
        </SearchField>
        {notice && (
          <div role="status">
            {notice}
            <Action name="Dismiss" icon={X} onPress={() => setNotice('')} />
          </div>
        )}
        <ListBox
          aria-label="Messages"
          selectionMode="single"
          selectionBehavior="replace"
          disallowEmptySelection
          selectedKeys={mail ? [mail.id] : []}
          onSelectionChange={(keys) => setSelected([...keys][0])}
          renderEmptyState={() => <p>No messages here</p>}
        >
          {visible.map((m) => (
            <ListBoxItem
              key={m.id}
              id={m.id}
              textValue={m.name + ' ' + m.subject}
              onPress={() => openMessage(m.id)}
            >
              {m.unread && <i aria-label="Unread" />}
              <Avatar mail={m} />
              <div className="summary">
                <div>
                  <strong>{m.name}</strong>
                  <time>{m.time}</time>
                </div>
                <div>
                  <b>{m.subject}</b>
                  {m.star && <Star className="gold" />}
                </div>
                <small>{m.body}</small>
              </div>
            </ListBoxItem>
          ))}
        </ListBox>
      </section>
      <section className="reader" inert={screen === 'nav' ? '' : undefined}>
        <header>
          <Action
            className="back"
            name="Message list"
            icon={ArrowLeft}
            onPress={() => setScreen('list')}
          />
          {mail && (
            <>
              <Toolbar aria-label="Message actions">
                <Action
                  name={mail.folder === 'Inbox' ? 'Archive' : 'Move to inbox'}
                  icon={mail.folder === 'Inbox' ? Archive : RotateCcw}
                  onPress={() => move(mail.folder === 'Inbox' ? 'Archive' : 'Inbox')}
                />
                {mail.folder !== 'Trash' && (
                  <Action name="Move to trash" icon={Trash2} onPress={() => move('Trash')} />
                )}
                <Action
                  name={mail.unread ? 'Mark read' : 'Mark unread'}
                  icon={mail.unread ? MailOpen : Mail}
                  onPress={() => patch({ unread: !mail.unread })}
                />
                <ToggleButton
                  aria-label="Star message"
                  title="Star message"
                  isSelected={!!mail.star}
                  onChange={(star) => patch({ star })}
                >
                  <Star />
                </ToggleButton>
                <MenuTrigger>
                  <Action name="More actions" icon={MoreHorizontal} />
                  <Popover>
                    <Menu
                      aria-label="More actions"
                      onAction={async (key) => {
                        if (key === 'copy') {
                          try {
                            await navigator.clipboard.writeText(mail.email);
                            setNotice('Address copied');
                          } catch {
                            setNotice('Clipboard unavailable');
                          }
                        } else move(key);
                      }}
                    >
                      <MenuItem id="copy">
                        <Copy />
                        Copy address
                      </MenuItem>
                      {['Inbox', 'Archive', 'Trash']
                        .filter((key) => key !== mail.folder)
                        .map((key) => (
                          <MenuItem key={key} id={key}>
                            Move to {key}
                          </MenuItem>
                        ))}
                    </Menu>
                  </Popover>
                </MenuTrigger>
              </Toolbar>
              <span className="position">
                {index + 1} of {visible.length}
              </span>
              <Action
                name="Previous message"
                icon={ChevronLeft}
                isDisabled={!index}
                onPress={() => openMessage(visible[index - 1].id)}
              />
              <Action
                name="Next message"
                icon={ChevronRight}
                isDisabled={index === visible.length - 1}
                onPress={() => openMessage(visible[index + 1].id)}
              />
            </>
          )}
        </header>
        {mail ? (
          <article key={mail.id}>
            <h2>{mail.subject}</h2>
            <div className="sender">
              <Avatar mail={mail} />
              <div>
                <strong>{mail.name}</strong> <small>{mail.email}</small>
                <small>{['Drafts', 'Sent'].includes(mail.folder) ? 'from me' : 'to me'}</small>
              </div>
              <time>{mail.time}</time>
            </div>
            {mail.id === 0 && <Alps />}
            <div className="body">
              {mail.id === 0 && <p>Hi Alex,</p>}
              <p>{mail.body}</p>
              {mail.id === 0 && (
                <>
                  <p>
                    If you’re heading there this autumn, start at the boathouse and follow the western
                    shore. Bring coffee and give yourself an extra hour for the walk back.
                  </p>
                  <p>
                    Until next time,
                    <br />
                    The Fieldwork team
                  </p>
                </>
              )}
            </div>
            <footer>
              {mail.folder === 'Drafts' ? (
                <Button onPress={() => setDraft(mail)}>
                  <Pencil />
                  Edit draft
                </Button>
              ) : (
                <Button onPress={() => setDraft({ email: mail.email, subject: 'Re: ' + mail.subject })}>
                  <Reply />
                  Reply
                </Button>
              )}
              <Button
                onPress={() =>
                  setDraft({
                    subject: 'Fwd: ' + mail.subject,
                    body: '\n\n— Forwarded message —\n' + mail.name + '\n' + mail.body,
                  })
                }
              >
                <Forward />
                Forward
              </Button>
            </footer>
          </article>
        ) : (
          <p>No message selected</p>
        )}
        <div className="status">
          <HardDrive />
          Local demo <span>React Aria Components</span>
        </div>
      </section>
      {draft && <Composer draft={draft} close={() => setDraft(null)} save={save} />}
    </main>
  );
}
createRoot(document.getElementById('root')).render(<Demo />);
