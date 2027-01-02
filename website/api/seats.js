'use strict';
// The device seats of a website subscription (billing_clients): at most CLIENT_LIMIT live ones.
//
// A seat is given in one transaction that holds the customer's row, so two devices signing in at once
// cannot both take the last one. A device that was removed (by the user, by signing out, or by a newer
// device taking the oldest seat) gets its seat back only after a new sign-in: every app up to 2.29 also
// registers when Billing merely refreshes, and that must not undo the removal. The server notes each
// proven sign-in (`noteSignin`), and the next seat given uses the note up.

const CLIENT_LIMIT = 5;
const SIGNIN_NOTE_MS = 60 * 60 * 1000;

// Live seats: not revoked, seen within 30 days. Newest first.
async function getActiveClients(db, billingCustomerId) {
  const [rows] = await db.execute(
    `SELECT id, client_id, client_name, platform, app_version, os_version, first_seen_at, last_seen_at
     FROM billing_clients
     WHERE billing_customer_id = ? AND revoked_at IS NULL AND last_seen_at >= NOW() - INTERVAL 30 DAY
     ORDER BY last_seen_at DESC`,
    [billingCustomerId]
  );
  return rows;
}

/** A code, a mail link or an activation token just proved who this is. Never fails the sign-in. */
async function noteSignin(db, stripeCustomerId, now = Date.now()) {
  try {
    await db.execute('UPDATE billing_customers SET signin_at = ? WHERE stripe_customer_id = ?', [now, stripeCustomerId]);
  } catch (err) {
    console.error('[billing] sign-in not noted:', err.code || err.message);
  }
}

/** Keeps this device's name and versions current, and says it was seen. Never revives a removed seat. */
async function touchSeat(db, billingCustomerId, { clientId, clientName, platform, appVersion, osVersion }) {
  await db.execute(
    `UPDATE billing_clients SET client_name = COALESCE(?, client_name), platform = COALESCE(?, platform),
     app_version = COALESCE(?, app_version), os_version = COALESCE(?, os_version), last_seen_at = NOW()
     WHERE billing_customer_id = ? AND client_id = ? AND revoked_at IS NULL`,
    [clientName || null, platform || null, appVersion || null, osVersion || null, billingCustomerId, clientId]
  );
}

/**
 * Gives `client` a seat, in the place of the oldest when all are taken. Returns the device that lost
 * its place, or null. Nothing happens for a removed device without a new sign-in.
 */
async function claimSeat(pool, billingCustomerId, client, now = Date.now()) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[customer]] = await conn.execute('SELECT signin_at FROM billing_customers WHERE id = ? FOR UPDATE', [billingCustomerId]);
    const [[seat]] = await conn.execute(
      'SELECT revoked_at FROM billing_clients WHERE billing_customer_id = ? AND client_id = ?', [billingCustomerId, client.clientId]);
    let replaced = null;
    const signedIn = !!customer?.signin_at && now - Number(customer.signin_at) < SIGNIN_NOTE_MS;
    if (seat && !seat.revoked_at) {
      await touchSeat(conn, billingCustomerId, client);
      // Used up too, or a device removed earlier could come back on this one's sign-in.
      await conn.execute('UPDATE billing_customers SET signin_at = NULL WHERE id = ?', [billingCustomerId]);
    } else if (!seat || signedIn) {
      const active = await getActiveClients(conn, billingCustomerId);
      if (active.length >= CLIENT_LIMIT) {
        const oldest = active[active.length - 1];
        await conn.execute('UPDATE billing_clients SET revoked_at = NOW() WHERE billing_customer_id = ? AND client_id = ?', [billingCustomerId, oldest.client_id]);
        replaced = { clientId: oldest.client_id, clientName: oldest.client_name, platform: oldest.platform, lastSeenAt: oldest.last_seen_at };
      }
      if (seat) {
        await conn.execute('UPDATE billing_clients SET revoked_at = NULL WHERE billing_customer_id = ? AND client_id = ?', [billingCustomerId, client.clientId]);
        await touchSeat(conn, billingCustomerId, client);
      } else {
        await conn.execute(
          `INSERT INTO billing_clients (billing_customer_id, client_id, client_name, platform, app_version, os_version)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [billingCustomerId, client.clientId, client.clientName || null, client.platform || null, client.appVersion || null, client.osVersion || null]
        );
      }
      await conn.execute('UPDATE billing_customers SET signin_at = NULL WHERE id = ?', [billingCustomerId]);
    }
    await conn.commit();
    return replaced;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = { CLIENT_LIMIT, getActiveClients, noteSignin, touchSeat, claimSeat };
