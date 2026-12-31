import assert from 'node:assert/strict';
const launch = 'thread=launch',
  inbox = 'thread=none';
const sidebar = async ({ tid, c, btn, $ }) => {
  await tid('email-list-count').first().waitFor();
  if (await btn('Folders').isVisible()) await c('Folders');
  else if (await btn('Expand sidebar').isVisible()) await c('Expand sidebar');
  // The saved views load after the start and push what stands below them down, from under a click.
  await tid('view-row-demo-invoices').waitFor();
};
const view = async ({ sheet, done }, name) => {
  // The timeline is a switch beside the view, not one of them.
  if (name === 'Timeline') await sheet.getByRole('switch', { name }).click();
  else {
    await sheet.locator('button').filter({ hasText: 'View' }).first().click();
    await sheet.getByText(name, { exact: true }).click();
  }
  await done();
};
const proofs = async ({ tid, sheet, done }) => {
  await tid('search-tags-button').click();
  await sheet.getByText('Proofs').click();
  await done();
  await tid('search-count').filter({ hasText: '2 matches' }).waitFor();
};
export function register({ test, mock }) {
  test(
    1,
    'panel=filters',
    'Applied the attachments filter and verified the reduced count and first visible sender.',
    async ({ sheet, done, list, tid, device }) => {
      await sheet.getByText('With attachments').click();
      await done();
      const expected = device === 'desktop' ? 9 : 10;
      await tid('email-list-count')
        .filter({ hasText: expected + ' of 218 emails' })
        .waitFor();
      assert.equal(await list.count(), expected);
      assert.match(await list.first().innerText(), /Ana Brandt/);
    },
  );
  test(
    2,
    launch,
    'Canceled a selection, then deleted one Inbox and one Sent message. Verified the other Inbox message remained, both selected messages went to Trash, and Undo restored all original IDs and folders.',
    async ({ c, $, see, tid, p, sheet, done, wait }) => {
      await c('Select emails in thread');
      const rows = $('.reader-pick');
      await rows.first().click();
      await rows.last().click();
      await see(/2 of 3 selected/);
      await c('Cancel thread selection');
      await tid('thread-email-header').first().waitFor();
      assert.equal(await tid('thread-email-header').count(), 3);
      const folders = () =>
        $('body').evaluate((el) =>
          window.__MAILVAULT_DEMO__.backend
            .snapshot()
            .messages.filter((m) => m.threadId === 'launch' && m.serverPresent)
            .map((m) => [m.uid, m.mailbox])
            .sort((a, b) => a[0] - b[0]),
        );
      const before = await folders();
      assert.deepEqual(before, [
        [201, 'INBOX'],
        [203, 'INBOX'],
        [204, 'Sent'],
      ]);
      await c('Select emails in thread');
      await rows.first().click();
      await rows.last().click();
      await see(/2 of 3 selected/);
      await p.keyboard.press('Delete');
      await sheet
        .getByText(/1 in Inbox · 1 in Sent/)
        .first()
        .waitFor();
      assert.match(await sheet.innerText(), /Unchanged.*1 in Inbox/);
      await done();
      await tid('undo-toast').filter({ hasText: 'Moved 2 messages to Trash' }).waitFor();
      const moved = await folders();
      assert.deepEqual(
        moved.filter((r) => r[1] !== 'Trash'),
        [[203, 'INBOX']],
      );
      assert.equal(moved.length, 3);
      await tid('undo-toast-button').click();
      await tid('undo-toast').waitFor({ state: 'hidden' });
      for (let i = 0; i < 30 && (await folders()).some((row) => row[1] === 'Trash'); i++) await wait(100);
      assert.deepEqual(await folders(), before);
      // With nothing ticked, Delete is for the whole thread in this folder.
      await tid('thread-email-header').first().waitFor();
      await p.keyboard.press('Delete');
      assert.match(await sheet.innerText(), /2 in Inbox[^]*Unchanged.*1 in Sent/);
      await p.keyboard.press('Escape');
      await sheet.waitFor({ state: 'hidden' });
      await tid('selection-action-bar').waitFor({ state: 'hidden' });
      await p.keyboard.press('Delete');
      await done();
      await tid('undo-toast').filter({ hasText: 'Moved 2 messages to Trash' }).waitFor();
      assert.deepEqual(
        (await folders()).filter((r) => r[1] !== 'Trash'),
        [[204, 'Sent']],
      );
    },
  );
  test(
    3,
    launch,
    'Expanded sender details, inspected the message ID, then hid details and verified the ID disappeared.',
    async ({ c, t, see, reader }) => {
      await reader.getByText('More', { exact: true }).first().click();
      await see(/demo-launch-001/);
      await c('Less');
      await t(/demo-launch-001/).waitFor({ state: 'hidden' });
    },
  );
  test(
    4,
    'profile=media&thread=external',
    'Loaded blocked remote content and checked the sample image actually decoded in the message frame.',
    async ({ tid, $ }) => {
      await tid('load-external-content').click();
      await tid('external-content-bar').waitFor({ state: 'hidden' });
      const image = $('iframe').first().contentFrame().locator('img').first();
      await image.waitFor();
      assert(await image.evaluate((el) => el.naturalWidth > 0));
    },
    'simulated',
  );
  test(
    5,
    launch,
    'Opened the PDF attachment and verified the first rendered page and a zoom change.',
    async ({ tid }) => {
      await tid('attachment-preview').first().click();
      const page = tid('attachment-pdf-page').first();
      await page.waitFor();
      const before = (await page.boundingBox()).width;
      await tid('attachment-viewer-zoom-in').click();
      await page.evaluate(
        (el, w) =>
          new Promise((res, rej) => {
            const end = Date.now() + 2500;
            function check() {
              if (el.getBoundingClientRect().width > w) res();
              else if (Date.now() > end) rej(new Error('No zoom'));
              else requestAnimationFrame(check);
            }
            check();
          }),
        before,
      );
    },
  );
  mock(
    6,
    'files',
    'Loaded locked and readable OpenPGP samples through the file simulator. Checked the import warning and decrypted indicator.',
    async ({ action, see, go }) => {
      await action('Preview locked message');
      await see(/Import your OpenPGP/);
      await go('test=files');
      await action('Preview unlocked message');
      await see('Decrypted with OpenPGP');
    },
  );
  test(
    7,
    inbox,
    'Clicked a mismatched sample link and verified the demo blocked navigation.',
    async ({ t, $, see, c }) => {
      await t('Your new statement is available').click();
      await $('iframe').first().contentFrame().locator('a').first().click();
      await see(/redirect.invalid/);
      await c('Cancel');
      assert.equal(await t(/External links stay closed/).count(), 0);
    },
    'simulated',
  );
  test(
    8,
    launch,
    'Checked sender correspondence totals and topics for Ana, then closed the panel.',
    async ({ tid, t, see }) => {
      const sender = tid('sender-insights-toggle').first();
      await sender.click();
      await see(/1 received, 0 sent/);
      await see('Common topics');
      await sender.click();
      await t('Common topics').waitFor({ state: 'hidden' });
    },
  );
  test(
    9,
    inbox,
    'Inspected the suspicious-sender warning and checked the actual sender address and unrelated domain.',
    async ({ tid, t, see }) => {
      await t('Please confirm your account details').click();
      await tid('sender-alert-icon').last().click();
      await see('account@unrelated.invalid');
      await see('unrelated.invalid');
    },
  );
  test(
    11,
    launch,
    'Inserted a quick reply and checked both the draft body and recipient.',
    async ({ tid, see, reader }) => {
      // The reply row appears below a temporary loading indicator. Ensure
      // we're replying to the intended body after the iframe has replaced it.
      const body = reader.locator('iframe[title="Email from Ana Brandt"]').first().contentFrame();
      await body
        .getByText(/The hero is warmer/)
        .first()
        .waitFor();
      await tid('quick-reply-chip').filter({ hasText: "Got it, I'll take care of it" }).click();
      await tid('compose-body').filter({ hasText: "Got it, I'll take care of it" }).waitFor();
      await see('ana@sizzlemedia.co');
    },
  );
  test(
    12,
    launch,
    'Forwarded from a conversation and edited the prefilled subject and message body.',
    async ({ c, tid }) => {
      await c('Forward');
      const subject = tid('compose-subject');
      await subject.waitFor();
      assert.match(await subject.inputValue(), /Rack|Round three/i);
      await subject.fill('Sample review');
      await tid('compose-body').locator('[contenteditable=true]').first().fill('Please review');
      assert.equal(await subject.inputValue(), 'Sample review');
      assert.match(await tid('compose-body').innerText(), /Please review/);
    },
  );
  test(
    15,
    inbox,
    'Dismissed the pinned follow-up to Dario and verified it disappeared from the inbox.',
    async ({ tid }) => {
      await tid('follow-up-pinned-to').filter({ hasText: 'Dario' }).first().waitFor();
      await tid('follow-up-dismiss').first().click();
      await tid('follow-up-pinned-to').filter({ hasText: 'Dario' }).first().waitFor({ state: 'hidden' });
    },
  );
  test(
    18,
    'panel=search',
    'Filtered by tag, then applied a recent search and verified the replacement query and result count.',
    async (ctx) => {
      await proofs(ctx);
      const { tid, sheet } = ctx;
      await tid('search-history-button').click();
      await sheet.locator('input').fill('Copen');
      await tid('search-recent').getByText('Copenhagen', { exact: true }).click();
      await tid('search-count').filter({ hasText: '2 matches' }).waitFor();
      assert.equal(await tid('mail-search-input').inputValue(), 'Copenhagen');
    },
  );
  test(
    19,
    'panel=search',
    'Saved the Proofs search as a view. The two matching messages are one conversation, so the view shows one row with its count.',
    async (ctx) => {
      await proofs(ctx);
      const { list, c, tid, $ } = ctx;
      const ids = () => list.evaluateAll((els) => els.map((e) => e.dataset.uid).sort());
      assert.deepEqual(await ids(), ['201', '203']);
      await c('Save view');
      await tid('save-view-name').fill('Review proofs');
      await tid('save-view-form').locator('[type=submit]').click();
      await $('.mail-list').getByText('Review proofs', { exact: true }).first().waitFor();
      assert.deepEqual(await ids(), ['201']);
      assert.equal(await list.first().getAttribute('data-thread-count'), '3');
    },
  );
  test(
    20,
    launch,
    'Removed Proofs from one message and checked the other tagged message stayed tagged.',
    async ({ reader, wait }) => {
      // The list row beside the reader has its own.
      const labels = reader.getByRole('button', { name: 'Remove tag Proofs' });
      await labels.first().waitFor();
      assert.equal(await labels.count(), 2);
      await labels.first().click();
      await wait(250);
      assert.equal(await labels.count(), 1);
    },
  );
  test(
    21,
    launch,
    'Assigned a client field and checked the value after reopening the thread.',
    async ({ $, tid, wait, go }) => {
      const input = tid('field-input-ref-0').first();
      // Compact layouts fold the fields under a summary. Desktop and iPad show them inline.
      const open = async () => {
        // The build turns the fold into a disclosure, so find its trigger by its text, not a tag.
        await input.waitFor({ state: 'attached' });
        if (!(await input.isVisible())) await $('.reader-fields :text-is("Fields")').first().click();
      };
      await open();
      await input.fill('Sample client');
      await input.blur();
      await wait(280);
      await $('body').evaluate(() => window.__MAILVAULT_DEMO__.flush());
      await go(launch);
      await open();
      assert.equal(await input.inputValue(), 'Sample client');
    },
  );
  test(
    22,
    launch,
    'Bookmarked a thread and checked the dock title, then removed the bookmark.',
    async ({ tid }) => {
      const toggle = tid('keep-toggle').first();
      await toggle.click();
      await tid('keep-bubble-title').filter({ hasText: 'Rack & Rind' }).waitFor();
      await toggle.click();
      await tid('keep-bubble').waitFor({ state: 'hidden' });
    },
  );
  test(
    23,
    'settings=views',
    'Renamed a saved view and checked the updated name in the list and reopened editor.',
    async ({ tid, wait }) => {
      const row = tid('views-row-demo-invoices'),
        name = tid('view-name');
      await row.click();
      await name.fill('Reviewed invoices');
      await name.blur();
      await wait(330);
      await tid('view-editor-form').getByText('Save', { exact: true }).click();
      await row.filter({ hasText: 'Reviewed invoices' }).waitFor();
      await row.click();
      assert.equal(await name.inputValue(), 'Reviewed invoices');
    },
  );
  test(
    24,
    inbox,
    'Starred the first thread through Quick actions, verified both inbox messages changed and undid the action.',
    async ({ c, f, tid }) => {
      await c('Quick actions');
      await f.getByRole('menuitem', { name: 'Star', exact: true }).first().press('Enter');
      await tid('undo-toast')
        .filter({ hasText: /Starred 2/ })
        .waitFor();
      await tid('undo-toast-button').click();
      await tid('undo-toast-button').waitFor({ state: 'hidden' });
    },
  );
  test(
    26,
    'panel=dates',
    'Selected a whole year and verified the bulk selection count matched the year total, then cleared selection.',
    async ({ tid, sheet, done, c }) => {
      // The deep link mounts the picker while accounts are still streaming.
      // Read the year after all 218 fixture messages are in its scope.
      await sheet.getByText(/218 emails shown/).waitFor();
      const year = sheet.getByRole('button', { name: /^2025\b/ });
      const n = (await year.innerText()).match(/(\d+) emails/)[1];
      await year.click();
      await sheet.getByRole('button', { name: 'Select ' + n + ' emails' }).waitFor();
      await done();
      const bar = tid('selection-action-bar');
      await bar.filter({ hasText: n + ' selected' }).waitFor();
      await c('Clear selection');
      await bar.waitFor({ state: 'hidden' });
    },
  );
  test(
    27,
    launch,
    'Moved a message to Suppliers and checked destination feedback.',
    async ({ btn, c, f, tid, see }) => {
      await tid('attachment-item').first().waitFor();
      const more = f.locator('.email-action-bar .quick-actions-trigger').first();
      if (await btn('Move').isVisible()) await c('Move');
      else {
        await more.click();
        await f.getByRole('menuitem', { name: 'Move', exact: true }).click();
      }
      await tid('move-folder-option').filter({ hasText: 'Suppliers' }).click();
      await see(/Moved.*Suppliers|Moved to|Undo/);
    },
  );
  test(
    28,
    'settings=unsubscribe',
    'Confirmed an unsubscribe request and checked that a new history entry named the sender.',
    async ({ tid, f }) => {
      await tid('unsubscribe-sender').first().click();
      await f.getByRole('button', { name: 'Unsubscribe', exact: true }).last().click();
      await tid('unsubscribe-history')
        .filter({ hasText: /MeatPad/i })
        .waitFor();
    },
  );
  test(
    30,
    inbox,
    'Expanded account folders, selected Suppliers, and checked the current mailbox title.',
    async (ctx) => {
      await sidebar(ctx);
      const { c, tid } = ctx;
      await c('Show folders of Prime Cut Studio');
      await tid('folder-row').filter({ hasText: 'Suppliers' }).first().click();
      await tid('mailbox-title').filter({ hasText: 'Suppliers' }).waitFor();
    },
  );
  test(
    33,
    'onboarding=1&profile=regular',
    'Changed the tour language to Spanish, switched back to English, went to the next step and returned.',
    async ({ tid, device }) => {
      await tid('onboarding-language-es').click();
      await tid('onboarding-continue').filter({ hasText: 'Continuar' }).waitFor();
      await tid('onboarding-language-en').click();
      await tid('onboarding-continue').click();
      // The phone keeps its mail in the app: it has no storage step.
      await tid(device === 'desktop' ? 'storage-row-mail' : 'onboarding-mechanisms').waitFor();
      await tid('onboarding-back').click();
      await tid('onboarding-language-en').waitFor();
    },
  );
  test(
    40,
    'action=compose',
    'Entered text, applied bold, inspected markup, then used Undo.',
    async ({ p, tid, c }) => {
      const body = tid('compose-body').locator('[contenteditable=true]').first();
      await body.fill('Round three');
      await body.press('ControlOrMeta+a');
      await c(/^Bold/);
      await body.locator('b,strong').first().waitFor();
      await c('Undo');
      assert.equal(await body.locator('b,strong').count(), 0);
    },
  );
  test(
    44,
    'page=contacts',
    'Created a contact with a sample address and verified the saved name.',
    async ({ tid, see }) => {
      await tid('contacts-new').click();
      await tid('person-name').fill('Sample Contact');
      await tid('person-add-email').click();
      await tid('person-email-0').fill('qa@sample.invalid');
      await tid('person-save').click();
      await see('Sample Contact');
    },
  );
  test(
    45,
    'page=insights',
    'Changed the activity range to 30 days and verified the event total decreased.',
    async ({ tid, f }) => {
      const total = tid('insights-total');
      await total.filter({ hasText: /\d+/ }).waitFor();
      const before = parseInt(await total.innerText());
      await tid('insights-range-preset').click();
      await f.getByRole('option', { name: 'Last 30 days' }).last().click();
      await total.filter({ hasNotText: String(before) + ' email' }).waitFor();
      assert(parseInt(await total.innerText()) < before);
    },
  );
  test(47, 'page=notes', 'Filtered the notes board to one note and starred it.', async ({ tid, c, see }) => {
    await tid('notes-filter').fill('Approved artwork');
    await tid('note-card').nth(1).waitFor({ state: 'hidden' });
    assert.equal(await tid('note-card').count(), 1);
    await c('Star');
    await see('Approved artwork');
    await tid('note-star').filter({ visible: true }).first().waitFor();
    assert.equal(await tid('note-star').first().getAttribute('title'), 'Remove star');
  });
  test(48, inbox, 'Started a 15-minute focus session and checked that the lock took over.', async (ctx) => {
    await sidebar(ctx);
    const { tid } = ctx;
    await tid('focus-button').first().click();
    await tid('focus-preset-15').click();
    await tid('focus-start').click();
    await tid('focus-lock').waitFor();
    await tid('focus-unlock-early').click();
    await tid('focus-unlock-confirm').click();
    await tid('focus-lock').waitFor({ state: 'hidden' });
  });
  test(
    50,
    inbox,
    'Enabled privacy masking, checked the obscured sender, then restored the original sender.',
    async (ctx) => {
      await sidebar(ctx);
      const { tid } = ctx;
      const privacy = tid('privacy-button').first(),
        sender = tid('row-sender').first();
      await privacy.click();
      await sender.filter({ hasText: /xxx/i }).waitFor();
      await privacy.click();
      await sender.filter({ hasText: 'Ana Brandt' }).waitFor();
    },
  );
  test(
    53,
    'panel=filters',
    'Enabled the timeline and jumped from the newest month to the oldest using the date scrubber.',
    async (ctx) => {
      await view(ctx, 'Timeline');
      const rail = ctx.tid('date-scrubber-rail').locator('input');
      await rail.waitFor({ state: 'attached' });
      await ctx.wait(380);
      const before = await rail.inputValue();
      await rail.press('Home');
      await ctx.tid('row-sender').first().filter({ hasNotText: 'Ana Brandt' }).waitFor();
      await ctx.wait(270);
      assert.notEqual(await rail.inputValue(), before);
    },
  );
  test(
    54,
    launch,
    'Created a view from a selected keyword in the reader and checked its creation notice.',
    async ({ tid, t }) => {
      await tid('view-builder-toggle').first().click();
      await t('artwork').click();
      await tid('view-builder-new').click();
      await tid('view-builder-notice').filter({ hasText: 'View created' }).waitFor();
    },
  );
  test(
    55,
    'panel=filters',
    'Changed the hidden views selection and checked that the mailbox total changed.',
    async ({ sheet, tid, done }) => {
      const count = tid('email-list-count');
      const before = await count.innerText();
      await sheet.locator('button').filter({ hasText: 'Hide from inbox' }).click();
      await tid('hide-view-mail-all').click();
      await done();
      await count.filter({ hasNotText: before }).waitFor();
    },
  );
  test(
    57,
    launch,
    'Displayed raw source and verified UTF-8 headers and plain text content.',
    async ({ c, reader, see }) => {
      await reader.getByText('More', { exact: true }).first().click();
      await c('View Source');
      await see(/Content-Type: text\/plain; charset=UTF-8/);
      await see(/The hero is warmer/);
    },
  );

  test(
    25,
    inbox,
    'Swiped right with a horizontal wheel gesture, marked the message read and undid the change.',
    async ({ list, tid, wait }) => {
      const row = list.nth(1);
      const face = row.locator('.ios-face');
      await face.waitFor();
      await face.dispatchEvent('wheel', { deltaX: -100 });
      await wait(260);
      await row.locator('.ios-delete.swipe-toggleRead').first().click();
      await tid('undo-toast').filter({ hasText: /read/i }).waitFor();
      await tid('undo-toast-button').click();
    },
  );
  test(
    29,
    'settings=appearance&section=window',
    'Switched to Chat, opened a sender and checked the conversation content.',
    async ({ $, tid, t }) => {
      await tid('settings-content').getByText('Chat', { exact: true }).first().click();
      await $('.settings-window').getByRole('button', { name: 'Close', exact: true }).last().click();
      await tid('sender-row').first().click();
      await t(/conversation|topic|Round three/i).waitFor();
    },
  );
  test(
    35,
    'settings=appearance&section=colors',
    'Turned advanced settings off and back on, checking that the diagnostic page disappeared and returned.',
    async ({ $, go }) => {
      const win = $('.settings-window'),
        toggle = win.locator('.settings-mode-toggle:visible .toggle-switch').first();
      // The phone's switch is on the list of settings. Back on a page a link opened leaves
      // Settings, so the list is opened the way its button opens it.
      if (!(await toggle.isVisible())) await go('settings=index');
      const diagnostic = win.getByText('Diagnostics', { exact: true }).first();
      await diagnostic.waitFor();
      await toggle.click();
      await diagnostic.waitFor({ state: 'hidden' });
      await toggle.click();
      await diagnostic.waitFor();
    },
  );
  test(
    37,
    inbox,
    'Verified a simulated verified sender logo decoded in the list and the reader. Checked the next sender had no logo.',
    async ({ list, tid }) => {
      const logo = list.first().getByTestId('bimi-logo');
      await logo.waitFor();
      assert(await logo.evaluate((e) => e.naturalWidth > 0));
      assert.equal(await list.nth(1).getByTestId('bimi-logo').count(), 0);
      await list.first().click();
      await tid('sender-header').first().getByTestId('bimi-logo').waitFor();
    },
    'simulated',
  );
  test(
    38,
    inbox,
    'Snoozed a conversation until tomorrow and verified it left the inbox.',
    async ({ c, f, tid, list }) => {
      const before = await list.first().getAttribute('data-uid');
      await c('Quick actions');
      await f
        .getByRole('menuitem', { name: /Snooze/ })
        .first()
        .press('Enter');
      await tid('snooze-preset-tomorrow').click();
      await list.first().filter({ hasNotText: 'Ana Brandt' }).waitFor();
      assert.notEqual(before, await list.first().getAttribute('data-uid'));
    },
  );
  test(
    39,
    inbox,
    'Created a subfolder under Clients and verified its new row in the folder tree.',
    async (ctx) => {
      await sidebar(ctx);
      const { c, tid, $ } = ctx;
      await c('Show folders of Prime Cut Studio');
      await tid('folder-row').filter({ hasText: 'Clients' }).first().click({ button: 'right' });
      await tid('folder-context-menu')
        .getByText(/New subfolder/)
        .click();
      const input = $('[role=dialog] input:visible').last();
      await input.fill('Sample project');
      await input.blur();
      await ctx.wait(230);
      await c('Create');
      await ctx.wait(420);
      if (!(await tid('folder-row').filter({ hasText: 'Sample project' }).count()))
        await tid('folder-toggle').first().click();
      await tid('folder-row').filter({ hasText: 'Sample project' }).first().waitFor();
    },
  );
  test(
    41,
    'action=compose',
    'Picked a contact and verified the address in the To field.',
    async ({ c, t, tid }) => {
      await c('Pick To from contacts');
      await t('ana@sizzlemedia.co').click();
      await tid('recipient-chip-text').first().waitFor();
      assert.equal(await tid('recipient-chip-text').first().getAttribute('title'), 'ana@sizzlemedia.co');
    },
  );
  test(
    42,
    'settings=help',
    'Prepared a sample bug report, edited its subject and kept the report unsent.',
    async ({ c, tid }) => {
      await c('Report Bug');
      await tid('bug-option-email').getByRole('button').first().click();
      const subject = tid('compose-subject');
      await subject.waitFor();
      await subject.fill('Sample display issue');
      assert.equal(await subject.inputValue(), 'Sample display issue');
    },
  );
  test(
    46,
    'panel=filters',
    'Switched to Explorer, entered the first group and returned to the root.',
    async (ctx) => {
      const { tid } = ctx;
      await view(ctx, 'Explorer');
      await tid('explorer-group-open').first().click();
      await tid('explorer-back').click();
      await tid('explorer-back').waitFor({ state: 'hidden' });
      await tid('explorer-group-open').first().waitFor();
    },
  );
  test(
    49,
    launch,
    'Changed thread export to Social, toggled redaction and canceled the export.',
    async ({ c, tid, t, btn }) => {
      await c('Thread options');
      await btn(/Export thread/).click();
      await t('Social').click();
      const tool = tid('social-redact-tool');
      await tool.waitFor();
      const before = await tool.getAttribute('aria-pressed');
      await tool.click();
      assert.notEqual(await tool.getAttribute('aria-pressed'), before);
      await c('Cancel');
      await tool.waitFor({ state: 'hidden' });
    },
  );
  mock(
    51,
    'restore&action=snapshot',
    'Restored a sample mailbox snapshot. Verified that the duplicate was skipped and five messages were recovered.',
    async ({ action, expect, device, go, tid, c, $ }) => {
      await action('Restore mailbox snapshot');
      await expect(/5 copies verified · 1 skipped/);
      if (device === 'desktop') {
        await go('settings=time-capsule');
        const snapshots = tid('settings-content').getByText(/emails · .*folders/);
        await snapshots.first().waitFor();
        const before = await snapshots.count();
        await c('Take Snapshot');
        await snapshots.nth(before).waitFor();
        await snapshots.first().click();
        await $('.snapshot-folders').first().waitFor();
      }
    },
  );
  test(
    52,
    inbox,
    'Pressed J in the list and verified the first message opened in the reader.',
    async ({ p, $, reader }) => {
      await $('.ios-mail')
        .first()
        .evaluate((el) => {
          el.tabIndex = -1;
          el.focus();
        });
      await p.keyboard.press('j');
      await reader.filter({ hasText: /Round three|Rack & Rind/ }).waitFor();
    },
  );
  test(
    56,
    'settings=appearance&section=sidebar',
    'Switched folder navigation to Tabs and verified the new tab strip after closing settings.',
    async ({ tid, $ }) => {
      await tid('settings-content').getByRole('button', { name: 'Tabs', exact: true }).first().click();
      await $('.settings-window').getByRole('button', { name: 'Close', exact: true }).last().click();
      await tid('folder-tabs').waitFor();
    },
  );
  test(
    59,
    'profile=free&action=offer&thread=none',
    'Dismissed the Premium nudge in the free inbox, then checked paid accounts suppress the same offer.',
    async ({ tid, go }) => {
      await tid('lifecycle-dismiss').first().click();
      await tid('lifecycle-pinned').waitFor({ state: 'hidden' });
      await go('action=offer&thread=none');
      await tid('row-sender').first().waitFor();
      assert.equal(await tid('lifecycle-pinned').count(), 0);
    },
    'simulated',
  );
  test(
    60,
    'action=lesson&thread=none',
    'Opened a lesson (from Settings on mobile) and changed a quiz answer.',
    async ({ $, tid, device, go }) => {
      if (device === 'desktop') {
        await $('[data-testid="lifecycle-pinned-row"],[data-testid="lifecycle-list-row"]').first().click();
      } else {
        await go('settings=help&label=settings.lessons.title');
        await tid('lesson-row').first().click();
      }
      await tid('tip-quiz').click();
      const choice = $('[data-testid="quiz-choice"][aria-pressed=false]:enabled').first();
      const val = await choice.getAttribute('data-value');
      await choice.click();
      await $('[data-testid="quiz-choice"][aria-pressed=true][data-value="' + val + '"]').waitFor();
    },
    'simulated',
  );
  test(
    61,
    'settings=accounts&section=profile',
    'Inserted a local signature image, resized it and verified the optimized file was applied.',
    async ({ $, tid, p, wait }) => {
      const input = tid('editor-image-input').first();
      const data = await input.evaluate(() => {
        const img = document.createElement('canvas');
        img.width = 1200;
        img.height = 240;
        const g = img.getContext('2d');
        g.fillStyle = '#135a68';
        g.fillRect(0, 0, img.width, img.height);
        g.fillStyle = 'white';
        g.font = '150px sans-serif';
        g.fillText('Studio sample', 70, 169);
        return img.toDataURL().split(',')[1];
      });
      await input.setInputFiles({
        name: 'signature.png',
        mimeType: 'image/png',
        buffer: Buffer.from(data, 'base64'),
      });
      const img = $('.settings-window .tiptap img').first();
      await img.click();
      const handle = $('[data-resize-handle="bottom-right"]').first();
      await handle.scrollIntoViewIfNeeded();
      const box = await handle.boundingBox();
      const dest = await img.boundingBox();
      await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await p.mouse.down();
      await p.mouse.move(dest.x + 80, dest.y + 16, { steps: 12 });
      await p.mouse.up();
      await tid('image-scale-apply').click();
      await wait(250);
      assert(await img.evaluate((el) => el.naturalWidth > 0 && el.naturalWidth < 1200));
    },
  );
  test(
    63,
    'onboarding=1&profile=empty',
    'Skipped onboarding from a step the tour can be skipped on, resumed and verified that step returned.',
    async ({ tid, device }) => {
      // The phone's last step ends the tour itself, so its first is the one to skip from.
      const step = tid(device === 'desktop' ? 'storage-row-mail' : 'onboarding-language-en');
      if (device === 'desktop') await tid('onboarding-continue').click();
      await step.waitFor();
      await tid('onboarding-skip').click();
      await tid('onboarding-resume').click();
      await step.waitFor();
    },
  );
  mock(
    66,
    'restore&action=index',
    'Rebuilt the search index for this device and verified the indexed count returned after progress.',
    async ({ lab, action, expect, device, go, tid }) => {
      if (device === 'desktop') {
        await action('Rebuild index');
        await expect(/Indexing/);
        await lab.getByText(/Ready · [1-9]/).waitFor({ timeout: 16000 });
      }
      await go('settings=storage');
      const status = tid('search-index-status');
      await status.waitFor();
      const before = await status.innerText();
      await tid('search-index-rebuild').click();
      await status.filter({ hasNotText: before }).waitFor();
      await status.filter({ hasText: before }).waitFor({ timeout: 16000 });
    },
  );
}
