# controls

MailVault's controls for Blood, drawn as today's app draws them. They hold no state: each takes its value and gives back the program's own message. Colors and faces come from `looks`, movement from `motions`.

- **To press**: `button` (`Kind`, `Size`, icon, busy, pill, wide; `high` where it stands beside a higher one), `icon_button` (`Spot`), `toolbar_button`, `link`.
- **To choose**: `switch`, `checkbox` (`Tick`), `segmented`, `tabs`, `choice_cards`, `pill_choice`. The three groups send a `Pick`; `pick.follow(mut cmds)` takes the keyboard along.
- **To type**: `field` (`Form`), `search_field`, `number_field`, `combo_box`, `chips`. `text_area_face` can be read and have the keyboard, not typed in. Give `State.w`, the width, where it is known: only then a field shows the app's ring.
- **To open a list**: `select_face` and the chevron of `combo_box` send `msg`. The list's anchor is the node `press_of(id)`, with `id` that of the part's key. During a `Runner`'s draw look places up in `scene.slab.shown` (`find`, `presented`): `scene.rect_of` misses new nodes there.
- **Amounts**: `slider`, `progress_bar`, `progress_ring` (`.None`: amount not known), `spinner`.
- **Marks**: `avatar`, `account_avatar`, `badge` (`Badge`), `key_hint`.
- **Rows**: `setting_row` (`Beside`; help below 620 wide stacks), `switch_row`, `section`, `editor_section`, `group_heading`, `nav_heading`.
- **Words** for other packages: `text_line`, `text_block`; they place letters where a browser does.

## Ids

The keyboard is not on the node of a control's key but on one inside: `press_of(id)` for buttons, links, switches, checkboxes and selects, `id.child("it")` for fields, `id.child("words").child("it")` for a combo box. Use these for `cmds.focus` and to compare with `scene.focused()`. An input handler put on the control itself would be a second Tab stop, so a tooltip goes through `button_with`, `icon_button_with` and `toolbar_button_with`.

```blood
controls.setting_row(mut v, c, "sync", "Keep mail on this computer", "Mail opens at once.", width, .Switch) { mut v =>
    controls.switch(mut v, c, "on", "Keep mail on this computer", s.keep, .Keep)
}
controls.button(mut v, c, "save", "Save changes", controls.Button { busy: s.saving }, .Save)
```

See-through colors are mixed beforehand, because Blood mixes in linear light and a browser doesn't. A part that doesn't lie on the page's own color gets it in `ground`.

## Measures

`measure/today.json` holds the shipped controls as Chromium shows them, in Blue and Sage, light and dark. To read them again, from the app's folder: `node <here>/measure/measure.mjs` (`--shots folder` for pictures). `measured_tests.blood` holds every part against it: 1 point, one 255th of a color. `gallery.blood` has all states; `samples/controls` shows them, and with `CONTROLS_LOG=1` prints their real sizes.

## Other than today, and why

- Each item of a group is a Tab stop: Blood can't take a pressable out of the Tab order.
- The ring of the keyboard focus is the app's, drawn here. Chips, search, and a field without `State.w` show Blood's: 1.5 thick in the theme's text color.
- While a field shows the app's ring, its edge keeps its color: only one node learns of the focus in Blood.
- The edge of `chips` doesn't turn to the accent while one types: a box doesn't learn that something in it has the focus.
- Colors change at once under the pointer; today it takes 150 ms. `Style.transition` moves what a draw declares, not Blood's hover colors.
- Hints have today's pale gray, which is hard to read on light ground.
- The slider's knob stays inside its track at both ends.
- `number_field` doesn't select its digits when it gets the focus; new digits push the old ones out.
- A text area is heard as a field of one line that is read only.
- A screen reader hears a checkbox as a switch, tabs, sliders and links as buttons, and progress as a group with a value. Blood has no role for them.
- Key hints stand in the app's normal face until `looks` has the typewriter one.

## Limits of Blood 0.0.28

- No typing over several lines on a computer, and no password field.
- On Linux no composing of Japanese, Korean and Chinese (neither X11 nor Wayland), and no other font steps in for letters that Instrument Sans lacks: they show as boxes.

## Not checked

- Anything on a Mac: VoiceOver, composing Japanese, fonts that step in, letter heights.
- Screens with more than one pixel per point.
- Reduce Motion, other than by `calm`.
