// The header over a list of mail: the menu button (the folder drawer), the title with the message
// count beside it (the count gives way first), the list's own tools (`tools`, the explorer
// switch), Select and Search, and under them all a line as wide as the header (`sub`: the account
// button and the status line over a folder). A folder's list (App.jsx) and a saved view's
// (ViewResults.jsx) wear the same one, so opening a view keeps the inbox's menu, Select and
// Search. Without `onSelect` there is no Select (a list still loading).
import React from 'react';
import { CheckSquare } from 'lucide-react';
import { Button } from '../components/ui/Button.jsx';
import { useT } from './i18n.js';
import { MenuIcon, SearchIcon } from './icons.jsx';

export default function ListHeader({ title, count = null, sub = null, tools = null, onMenu, onSelect = null, onSearch }) {
  const t = useT();
  return (
    <header className="mv-header">
      <Button variant="ghost" size="touch" icon aria-label={t('mobile.drawer.open')} onClick={onMenu}>
        <MenuIcon />
      </Button>
      <div className="mv-header__titles">
        <div className="mv-header__line">
          <h1 className="mv-header__title" dir="auto">{title}</h1>
          {count != null && <span className="mv-header__count">{t('common.messageCount', { count })}</span>}
        </div>
      </div>
      {tools}
      {onSelect && (
        <Button variant="ghost" size="touch" icon data-mv-select-open aria-label={t('mobile.quickActions.select')} onClick={onSelect}>
          <CheckSquare size={22} aria-hidden="true" />
        </Button>
      )}
      <Button variant="ghost" size="touch" icon data-mv-search-open aria-label={t('mobile.search.open')} onClick={onSearch}>
        <SearchIcon />
      </Button>
      {/* The header's second row, under the title and the tools alike (mobile.css). */}
      {sub && <div className="mv-header__sub">{sub}</div>}
    </header>
  );
}
