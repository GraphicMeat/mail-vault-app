# words

MailVault's nine languages (en, es, fr, it, de, pt-BR, ja, ko, zh-Hans), and dates, numbers and sizes as today's app writes them. Uses `std` only.

```blood
let w = words.Words.load(assets, words.choose(saved, computer), computer_first)?
w.t("sidebar.settings")
w.tv("common.selectedCount", [("count", .Count(3)), ("n", .Text(w.count(3)))])
w.rich("search.foundResults", [("count", .Count(3))], [.Bold])     // runs of text with their look
w.email_date(words.When { at, offset }, now, words.DatePrefs {})   // the list's date column
```

`assets` is a folder holding this package's `assets/words` and `assets/formats`: **the program must put both beside itself.** `offset` is `std.sys.Clock.zone_offset` of that instant, not of now.

## What it offers
- Languages: `LANGS`, `Lang.code/of/native_name/english_name/flag`, `choose`, `pick`, `computer_languages`, `from_apple`.
- Text: `Words.load/switch/tag/t/tv/rich`, `fill`, `runs`, `plural`; `Var.Text/Count`, `Mark`, `Run`. Only English and the chosen catalog are in memory.
- Dates: `time`, `email_date`, `date_only`, `date_time`, `row_date_time`, `date_long`, `relative`, `ago`, `month_year`, `range`, `first_day`, `pattern` (date-fns), and `date(Shape, When, Loc, Hour)` for every other layout.
- Numbers: `count`, `duration` (search), `net_duration`, `percent`, `delay`, `list`, `bytes`, `file_size`, `backup_size`, `capsule_size`, `money`.

## Shapes, and where today's app has them
`Loc.Region` is `intlLocale()` (English in the computer's region), `.App` is `getLocale()`, `.Chart` is `chartLocale()` (English is en-GB).

| Shape | Loc | Used by |
| --- | --- | --- |
| `Time` (+12/24) | Region | `emailDateCore.formatTimeOf`, `DateTimePicker` slots, `SendLater`; `viewContext` |
| `Day`, `DayYear` | Region | list and detail dates (`emailDateCore`, `dateFormat`) |
| `DayYear` | Region, App | `NoteCard`, `SearchDateRange`, `viewContext` |
| `LongDate` | Region; Chart; App | `formatDateLong`; `insights/*` (`chartFormat`, `SenderMap`, `SenderTimeline`, `ActivityCalendar`); `explorer.dayLabel` |
| `Weekday`, `WeekdayShort`, `WeekdayNarrow` | Region; Chart | list, chat list, `DateTimePicker`; `ActivityCalendar` |
| `MonthYear`, `Month`, `MonthShort`, `MonthShortYear`, `Year` | Region/App/Chart | `formatMonthYear`, `explorer`, `ViewAttachmentsDownload`, `SearchDateRange`, `ActivityCalendar` |
| `WeekdayTime` | Region | `EmailRow` snooze, `SnoozePicker`, `SendLater` |
| `DayTime` | Region | `SchedulePicker`, `SendLater`, `DateTimePicker` trigger |
| `FullDate` | Region | `DateTimePicker` day names |
| `MediumDateTime` | Region | `formatWallClock` default |
| `LongDateTime` | Chart | `SenderTimeline` marks |
| `TimeSeconds` | App | `DaemonSettings`, `NotificationsView` |
| `NumericDate` | App | `SmimeView`, `EncryptionView`, `PgpStatus`, `ViewPreviewView` |
| `NumericDateTime` | App | `InsightsPage` "updated" |
| `MinuteDate` | App | `InsightsMessages` |
| `range` (`formatRange` medium) | App | `SearchTools` chip |
| `pattern` | language | date presets and the custom format |

## Remaking the data
With a mail-vault-app checkout that has `node_modules`, Node 22 or 24:
`node gen/copy.mjs <checkout> && node gen/formats.mjs <checkout> && node gen/oracle.mjs <checkout>`.
The catalogs are copied whole: the desktop reads `mobile.` keys too.

## Wanted differences
- `choose` follows the computer's languages when nothing is saved, as today's phone does. Today's desktop starts in English and never sniffs; pass an empty list for that.
- Where today calls `toLocale…String()` with no locale (`NotificationsView`, `ViewPreviewView`), the computer's language leaks into the app; use `.App`.
- A POSIX name such as `de_DE.UTF-8` counts as its language and region.

## Not here
`tErr` (error codes with English in brackets), `isUiString`, country names (`NetworkMapView`), sorting by language (`Intl.Collator`), a store plan's per-month price in the store's currency (`storeBilling`), sizes from a fractional MB count (`StorageSettings`; pass bytes). `pattern` writes year, month, day, weekday, AM/PM, hour, minute, second and `do`; rarer date-fns tokens give `.None`, so the fallback format shows.

## Faces
- Every accented letter of the five European languages is in all six faces of `assets/`. Missing: `→ ⌘ ⭐`, U+202F (French thousands), and all Japanese, Korean and Chinese characters.
- Linux: Blood 0.0.28 falls back to one face only (DejaVu Sans, else Noto Sans; `linux/text_linux.c`), so Japanese, Korean and Chinese draw as boxes, in our face and in the default one (`samples/words/faces.png`). A CJK face registered by name (`r.font(23, "WenQuanYi Zen Hei")`) draws them, mixed lines too.

## Not checked
- Mac. From the source, `mac/metal_mac.m` lays text out with CoreText lines and keeps the cascade's fallback faces, so missing characters should come from system fonts.
- The oracle is Node 22 (ICU 78, CLDR 48). The Mac's web view has its own ICU; in particular it may keep U+202F before AM/PM where Node writes a space.
- `computer_languages` on macOS (`defaults read -g AppleLanguages`), and inside a sandbox.
- The clock change is tested for Europe/Vilnius; other zones only change the offset the program passes in.
