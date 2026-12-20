// Approval build only: sample queries, batch telemetry and review links.
export default {
  name: 'desktop-search',
  enforce: 'pre',
  transform(code, id) {
    if (id.endsWith('/src/stores/searchStore.js')) {
      return code
        .replace(
          "import { viewDefFromRequest } from '../utils/viewDefFromSearch';",
          "import { searchDefinition as viewDefFromRequest } from '../../prototypes/desktop/views.js';",
        )
        .replace(
          'lastSequence: frame.sequence,',
          'lastSequence: frame.sequence, mobileBatches: frame.mobileBatches,',
        )
        .replaceAll('searchSearched: null,', 'searchSearched: null, mobileBatches: null,')
        .replace(
          "location: 'all', // 'all' | 'server' | 'local'",
          "location: new URLSearchParams(location.search).get('source') === 'local' ? 'local' : 'all',",
        );
    }
    if (id.endsWith('/src/components/EmailList.jsx')) {
      return code.replace(
        'const [showSearch, setShowSearch] = useState(false);',
        "const [showSearch, setShowSearch] = useState(() => new URLSearchParams(location.search).get('panel') === 'search');",
      );
    }
    if (id.endsWith('/src/components/SearchBar.jsx')) {
      return code
        .replace(
          'const [showFilters, setShowFilters] = useState(false);',
          `
        const picker = new URLSearchParams(location.search).get('picker');
        const batches = useSearchStore(s => s.mobileBatches);
        const [showFilters, setShowFilters] = useState(picker === 'date' || picker === 'filters');`,
        )
        .replace(
          'data-testid="search-lanes">',
          `$&
           {batches?.mailboxes > 1 && <span data-testid="mobile-search-batches" data-limit={batches.limit}>
            {batches.mailboxes} mailboxes · {batches.count} {batches.count === 1 ? 'batch' : 'batches'}
           </span>}`,
        );
    }
    if (id.endsWith('/src/ui/mail/SearchDateRange.jsx')) {
      return code.replace(
        'const [side, setSide] = useState(null);',
        "const [side, setSide] = useState(new URLSearchParams(location.search).get('picker') === 'date' ? 'dateFrom' : null);",
      );
    }
    if (id.endsWith('/src/ui/mail/SearchTools.jsx')) {
      return (
        "let previewPicker = new URLSearchParams(location.search).get('picker');\n" +
        "const examples = { from: 'from:ana@sizzlemedia.co', tag: 'tag:Proofs', to: 'to:rowan@primecut.studio' };\n" +
        code
          .replace(
            'const [sheet, setSheet] = useState(null);',
            `
          const [sheet, setSheet] = useState(['history', 'tags'].includes(previewPicker) ? previewPicker : null);
          useEffect(() => { previewPicker = null; }, []);`,
          )
          .replaceAll('op.example', '(examples[op.id] || op.example)')
      );
    }
  },
};
