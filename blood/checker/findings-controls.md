# What packages/controls draws otherwise than today's app

Compared: `packages/controls` at 7cd937e (branch base-controls) with today's parts in `data/parts.*.json`, 130 of today's 159 keys.

| Theme | alike | differences |
|---|---|---|
| Blue light | 85 of 130 | 110 |
| Blue dark | 79 of 130 | 128 |
| Teal light | 85 of 130 | 110 |
| Teal dark | 85 of 130 | 110 |

Run it again on a branch that has controls and checker:

    blood pkg lock && blood build checkcontrols.main -o /tmp/checkcontrols
    /tmp/checkcontrols checker/data/parts.blue-light.json /tmp/ours.json 8 light
    node checker/compare.mjs checker/data/parts.blue-light.json /tmp/ours.json --only button,iconbutton,switch,checkbox,field,textarea,numberfield,select,combobox,segmented,tabs,choicecards,progressbar,progressring,spinner,avatar,badge,settingrow

Dark is `8 dark`; Teal is `2 light` and `2 dark`.

## To fix in controls (values of Blue light)

1. **Focus ring, every part**: 1.5 thick in `#76777a`; today 2 thick in the accent (`#0064c8`, on a checkbox `#086ca5`). Most of the list is this.
   - Switch: today the ring's outer edge is 5 points outside, ours 3.5.
   - Tabs and segmented choice: today the ring is white, 2 thick and inside the chosen item; ours lies outside it.
   - Select: the part's ring is 1.2 narrower than today's.
2. **Field, number field, text area, combo box: no ring on focus.** Today has it, 4 points outside, besides the colored border (combo box: 204x28 at 5,2).
3. **Hint words** in field, text area and combo box: ours `#405776`, today `#9ca3af`.
4. **Number field**: today has a ground (`#f6f7fa`), ours none; on focus today's border stays `#dfe3e9` and a 1 point ring comes around it, ours colors the border.
5. **Choice cards**: today the chosen card's ring lies 1 point outside the card (237x88), ours on its edge (235x86). On focus today also rings the 241x44 box at 242,45.
6. **Segmented choice, disabled**: the border of the chosen item has to fade too (`#abc8ec`, ours `#5895df`).
7. **Tabs, hover**: ground `#e7eef9`, ours `#d4e2ec`.
8. **Setting row with a select**: 71.5 high, today 67.5; words sit 2 to 4.25 lower. **With a switch**: the switch sits 1.95 too high.
9. **Unread badge**: today's digits are all equally wide (tabular): "12" is 13.2 wide, ours 10.36.
10. **Text area**: says no role to a screen reader, today `textbox`.
11. **Sizes not offered**: icon button of 40, progress ring of 24.

## To fix elsewhere

- **looks, dark Blue**: "strong" is `#7189a7`, the app shows `#77889e`. This alone is the 18 differences dark Blue has more (switch and checkbox when off, choice cards).
- **layers**: the open lists of select and combo box (`select.plain.open`, `combobox.plain.open`).

## Perhaps wanted

Spinner and busy button turn a canvas drawing instead of the `loader` icon, as Blood can't turn a view. If that stays, `wanted.txt` needs these lines; they are not in it, so they count as BAD now:

    spinner.* | missing | Blood can't turn an icon, so the arc is drawn
    spinner.* | extra | the same arc
    button.primary.loading | missing | Blood can't turn an icon, so the arc is drawn
    button.primary.loading | extra | the same arc

## Not compared

- `chip.*` and `searchfield.*`: today's page shows the mail list's (search 46 high), the package has the settings' ones (36 high).
- Menus, popovers, tooltips, dialogs, alerts, toasts and the tray: `packages/layers`.

## Movements (packages/motions, same commit)

`dialog.open`, `scrim.open` and `tray.enter` are alike. **`toast.enter` and `toast.leave` are wrong**: 26% of the way off at 64 ms, as the package eases in and out and today's toast only eases out (`0, 0, .58, 1`, 0.2 s). `switch.on`, `progressbar.fill` and `progressring.fill` were not played.

## Every line, Blue light

    badge.unread.rest | x | text "12" x: today 6, ours 7.42 (1.42, allowed 1)
    badge.unread.rest | w | text "12" w: today 13.2, ours 10.36 (-2.84, allowed 1)
    button.accentTint.focus | border_width | box 90x44 at -4,-4 border_width: today 2, ours 1.5 (-0.5, allowed 0.25)
    button.accentTint.focus | border | box 90x44 at -4,-4 border: today #0064c8, ours #76777a
    button.danger.focus | border_width | box 90x44 at -4,-4 border_width: today 2, ours 1.5 (-0.5, allowed 0.25)
    button.danger.focus | border | box 90x44 at -4,-4 border: today #0064c8, ours #76777a
    button.dangerTint.focus | border_width | box 90x44 at -4,-4 border_width: today 2, ours 1.5 (-0.5, allowed 0.25)
    button.dangerTint.focus | border | box 90x44 at -4,-4 border: today #0064c8, ours #76777a
    button.ghost.focus | border_width | box 89x44 at -4,-4 border_width: today 2, ours 1.5 (-0.5, allowed 0.25)
    button.ghost.focus | border | box 89x44 at -4,-4 border: today #0064c8, ours #76777a
    button.link.focus | border_width | box 89x44 at -4,-4 border_width: today 2, ours 1.5 (-0.5, allowed 0.25)
    button.link.focus | border | box 89x44 at -4,-4 border: today #0064c8, ours #76777a
    button.primary.focus | border_width | box 91x44 at -4,-4 border_width: today 2, ours 1.5 (-0.5, allowed 0.25)
    button.primary.focus | border | box 91x44 at -4,-4 border: today #0064c8, ours #76777a
    button.primary.loading | missing | icon loader: not drawn by us, #f8f9fb
    button.primary.loading | extra | drawing 14x14 at 16,11: drawn only by us
    button.secondary.focus | border_width | box 92x46 at -4,-4 border_width: today 2, ours 1.5 (-0.5, allowed 0.25)
    button.secondary.focus | border | box 92x46 at -4,-4 border: today #0064c8, ours #76777a
    button.subtle.focus | border_width | box 90x44 at -4,-4 border_width: today 2, ours 1.5 (-0.5, allowed 0.25)
    button.subtle.focus | border | box 90x44 at -4,-4 border: today #0064c8, ours #76777a
    checkbox.off.focus | border_width | box 24x24 at -4,-4 border_width: today 2, ours 1.5 (-0.5, allowed 0.25)
    checkbox.off.focus | border | box 24x24 at -4,-4 border: today #086ca5, ours #76777a
    checkbox.on.focus | border_width | box 24x24 at -4,-4 border_width: today 2, ours 1.5 (-0.5, allowed 0.25)
    checkbox.on.focus | border | box 24x24 at -4,-4 border: today #086ca5, ours #76777a
    choicecards.plain.focus | w | box 237x88 at 244,-1 w: today 237, ours 235 (-2, allowed 1)
    choicecards.plain.focus | h | box 237x88 at 244,-1 h: today 88, ours 86 (-2, allowed 1)
    choicecards.plain.focus | border_width | box 243x94 at 241,-4 border_width: today 2, ours 1.5 (-0.5, allowed 0.25)
    choicecards.plain.focus | border | box 243x94 at 241,-4 border: today #0064c8, ours #76777a
    choicecards.plain.focus | missing | box 241x44 at 242,45: not drawn by us
    choicecards.plain.hover | w | box 237x88 at 244,-1 w: today 237, ours 235 (-2, allowed 1)
    choicecards.plain.hover | h | box 237x88 at 244,-1 h: today 88, ours 86 (-2, allowed 1)
    choicecards.plain.rest | w | box 237x88 at 244,-1 w: today 237, ours 235 (-2, allowed 1)
    choicecards.plain.rest | h | box 237x88 at 244,-1 h: today 88, ours 86 (-2, allowed 1)
    combobox.empty.rest | color | text "Pick one" color: today #9ca3af, ours #405776
    combobox.plain.focus | missing | box 204x28 at 5,2: not drawn by us
    combobox.plain.open | missing | only on today's side
    field.dialog.empty.focus | missing | box 328x46 at -4,-4: not drawn by us
    field.dialog.filled.focus | missing | box 328x46 at -4,-4: not drawn by us
    field.empty.disabled | color | text "Your name" color: today #9ca3af, ours #405776
    field.empty.focus | color | text "Your name" color: today #9ca3af, ours #405776
    field.empty.focus | missing | box 150x44 at -4,-4: not drawn by us
    field.empty.hover | color | text "Your name" color: today #9ca3af, ours #405776
    field.empty.rest | color | text "Your name" color: today #9ca3af, ours #405776
    field.filled.focus | missing | box 150x44 at -4,-4: not drawn by us
    iconbutton.ghost.focus | border_width | box 44x44 at -4,-4 border_width: today 2, ours 1.5 (-0.5, allowed 0.25)
    iconbutton.ghost.focus | border | box 44x44 at -4,-4 border: today #0064c8, ours #76777a
    iconbutton.lg.rest | w | part w: today 40, ours 36 (-4, allowed 1)
    iconbutton.lg.rest | h | part h: today 40, ours 36 (-4, allowed 1)
    iconbutton.lg.rest | x | icon star x: today 11, ours 9 (-2, allowed 1)
    iconbutton.lg.rest | y | icon star y: today 11, ours 9 (-2, allowed 1)
    numberfield.plain.focus | ground | box 80x38 at 0,0 ground: today #f6f7fa, ours none
    numberfield.plain.focus | border | box 80x38 at 0,0 border: today #dfe3e9, ours #086ca5
    numberfield.plain.focus | missing | box 82x40 at -1,-1: not drawn by us
    numberfield.plain.focus | missing | box 88x46 at -4,-4: not drawn by us
    numberfield.plain.rest | ground | box 80x38 at 0,0 ground: today #f6f7fa, ours none
    progressring.60.rest | w | part w: today 24, ours 16 (-8, allowed 1)
    progressring.60.rest | h | part h: today 24, ours 16 (-8, allowed 1)
    progressring.60.rest | w | drawing 24x24 at 0,0 w: today 24, ours 16 (-8, allowed 1)
    progressring.60.rest | h | drawing 24x24 at 0,0 h: today 24, ours 16 (-8, allowed 1)
    segmented.plain.disabled | border | box 86x28 at 81,3 border: today #abc8ec, ours #5895df
    segmented.plain.focus | x | box 86x28 at 81,3 x: today 80.89, ours 77.36 (-3.53, allowed 1)
    segmented.plain.focus | y | box 86x28 at 81,3 y: today 3, ours -0.5 (-3.5, allowed 1)
    segmented.plain.focus | w | box 86x28 at 81,3 w: today 86.19, ours 93.16 (6.97, allowed 1)
    segmented.plain.focus | h | box 86x28 at 81,3 h: today 28, ours 35 (7, allowed 1)
    segmented.plain.focus | corner | box 86x28 at 81,3 corner: today 6, ours 9.5 (3.5, allowed 1)
    segmented.plain.focus | border_width | box 86x28 at 81,3 border_width: today 2, ours 1.5 (-0.5, allowed 0.25)
    segmented.plain.focus | border | box 86x28 at 81,3 border: today #ffffff, ours #76777a
    select.plain.focus | w | box 108x44 at -4,-4 w: today 108.23, ours 107 (-1.23, allowed 1)
    select.plain.focus | border_width | box 108x44 at -4,-4 border_width: today 2, ours 1.5 (-0.5, allowed 0.25)
    select.plain.focus | border | box 108x44 at -4,-4 border: today #0064c8, ours #76777a
    select.plain.open | missing | only on today's side
    settingrow.select.rest | h | part h: today 67.5, ours 71.5 (4, allowed 1)
    settingrow.select.rest | y | box 136x38 at 346,15 y: today 14.75, ours 16.75 (2, allowed 1)
    settingrow.select.rest | y | text "Choose a folder" y: today 24.75, ours 26.75 (2, allowed 1)
    settingrow.select.rest | y | text "Backup" y: today 13, ours 15 (2, allowed 1)
    settingrow.select.rest | y | text "Copies every mail to your driv" y: today 38, ours 42.25 (4.25, allowed 1)
    settingrow.switch.rest | y | box 44x24 at 346,23 y: today 22.7, ours 20.75 (-1.95, allowed 1)
    settingrow.switch.rest | y | box 20x20 at 368,25 y: today 24.7, ours 22.75 (-1.95, allowed 1)
    spinner.plain.rest | missing | icon loader: not drawn by us, #0064c8
    spinner.plain.rest | extra | drawing 14x14 at 0,0: drawn only by us
    switch.off.focus | x | box 54x34 at -5,-5 x: today -5, ours -3.5 (1.5, allowed 1)
    switch.off.focus | y | box 54x34 at -5,-5 y: today -5, ours -3.5 (1.5, allowed 1)
    switch.off.focus | w | box 54x34 at -5,-5 w: today 54, ours 51 (-3, allowed 1)
    switch.off.focus | h | box 54x34 at -5,-5 h: today 34, ours 31 (-3, allowed 1)
    switch.off.focus | corner | box 54x34 at -5,-5 corner: today 17, ours 15.5 (-1.5, allowed 1)
    switch.off.focus | border_width | box 54x34 at -5,-5 border_width: today 2, ours 1.5 (-0.5, allowed 0.25)
    switch.off.focus | border | box 54x34 at -5,-5 border: today #0064c8, ours #76777a
    switch.on.focus | x | box 54x34 at -5,-5 x: today -5, ours -3.5 (1.5, allowed 1)
    switch.on.focus | y | box 54x34 at -5,-5 y: today -5, ours -3.5 (1.5, allowed 1)
    switch.on.focus | w | box 54x34 at -5,-5 w: today 54, ours 51 (-3, allowed 1)
    switch.on.focus | h | box 54x34 at -5,-5 h: today 34, ours 31 (-3, allowed 1)
    switch.on.focus | corner | box 54x34 at -5,-5 corner: today 17, ours 15.5 (-1.5, allowed 1)
    switch.on.focus | border_width | box 54x34 at -5,-5 border_width: today 2, ours 1.5 (-0.5, allowed 0.25)
    switch.on.focus | border | box 54x34 at -5,-5 border: today #0064c8, ours #76777a
    tabs.plain.focus | x | box 66x28 at 3,3 x: today 3, ours -0.5 (-3.5, allowed 1)
    tabs.plain.focus | y | box 66x28 at 3,3 y: today 3, ours -0.5 (-3.5, allowed 1)
    tabs.plain.focus | w | box 66x28 at 3,3 w: today 65.69, ours 72.7 (7.01, allowed 1)
    tabs.plain.focus | h | box 66x28 at 3,3 h: today 28, ours 35 (7, allowed 1)
    tabs.plain.focus | corner | box 66x28 at 3,3 corner: today 6, ours 9.5 (3.5, allowed 1)
    tabs.plain.focus | border_width | box 66x28 at 3,3 border_width: today 2, ours 1.5 (-0.5, allowed 0.25)
    tabs.plain.focus | border | box 66x28 at 3,3 border: today #ffffff, ours #76777a
    tabs.plain.hover | ground | box 77x28 at 71,3 ground: today #e7eef9, ours #d4e2ec
    textarea.empty.focus | role | part role: today textbox, ours none
    textarea.empty.focus | color | text "Write a note" color: today #9ca3af, ours #405776
    textarea.empty.focus | missing | box 150x82 at -4,-4: not drawn by us
    textarea.empty.rest | role | part role: today textbox, ours none
    textarea.empty.rest | color | text "Write a note" color: today #9ca3af, ours #405776
    textarea.filled.focus | role | part role: today textbox, ours none
    textarea.filled.focus | missing | box 150x82 at -4,-4: not drawn by us
    textarea.filled.rest | role | part role: today textbox, ours none
