
    const firebaseConfig = {
        apiKey: "AIzaSyDssPwJJfCpDJCdxqDlrSzMDqWn4xJdvLI",
        authDomain: "sarvadharani-seeds-31db6.firebaseapp.com",
        projectId: "sarvadharani-seeds-31db6",
        storageBucket: "sarvadharani-seeds-31db6.firebasestorage.app",
        messagingSenderId: "867103212119",
        appId: "1:867103212119:web:e4464711483d2098a95912",
        measurementId: "G-SXHC1DQKQT"
    };

    firebase.initializeApp(firebaseConfig);
    const cloudDb = firebase.firestore();
    const cloudAuth = firebase.auth();

    // Real Firebase Authentication (email/password) — each staff member
    // signs in with their own account (created ahead of time by an admin
    // in the Firebase Console: Authentication > Users > Add user, not
    // self-registered here). Firestore's security rule checks this same
    // sign-in via `request.auth != null`, so the login screen and the
    // database access are backed by the same real accounts. See
    // handleAdminLogin() further down for where sign-in actually happens.

    // Lets the app keep working with no internet and push the queued
    // changes automatically once the connection comes back.
    cloudDb.enablePersistence({ synchronizeTabs: true }).catch(err => {
        console.warn('Firestore offline persistence not enabled:', err.code);
    });

    // Two Firestore locations now, instead of one:
    //  - CLOUD_DOC: parties, stock items, accounts, groups, settings —
    //    small, changes rarely, stays as one shared document.
    //  - TXN_COL: one document PER VOUCHER. Previously every voucher lived
    //    inside a single giant array on CLOUD_DOC, so posting/editing/
    //    deleting ANY voucher re-uploaded the ENTIRE transaction history,
    //    and the whole dataset was capped by Firestore's 1MB per-document
    //    limit. Splitting transactions into their own collection means a
    //    single voucher change only ever moves that one small record.
    const CLOUD_DOC = cloudDb.collection('sarvadharaniSeeds').doc('appData');
    const TXN_COL = cloudDb.collection('sarvadharaniSeeds_transactions');
    // Append-only audit trail: one document per action, never edited or
    // deleted. Kept in its own collection (not inside the voucher) so the
    // record survives the voucher itself being deleted — which is exactly
    // the case you most need a trail for.
    const AUDIT_COL = cloudDb.collection('sarvadharaniSeeds_audit');
    let auditLog = JSON.parse(localStorage.getItem('tally_mob_audit')) || [];

    // Records who did what, to which voucher, and when. Called at the point
    // a change is actually committed, so a cancelled or failed action leaves
    // no entry. Writes straight to Firestore rather than going through the
    // debounced sync, because an audit entry must not be lost if the tab is
    // closed a moment later.
    function logAudit(action, txn, extra) {
        try {
            const entry = {
                id: Date.now() + '-' + Math.random().toString(36).slice(2, 8),
                action: action,                       // Created | Edited | Deleted
                invNo: (txn && txn.invNo) || '',
                type: (txn && (txn.customVoucherTypeName || txn.type)) || '',
                party: (txn && txn.partyName) || '',
                amount: (txn && txn.grandTotal) || 0,
                user: currentUserEmail() || 'unknown',
                at: Date.now(),
                note: extra || ''
            };
            auditLog.unshift(entry);
            // Keep the local cache bounded; the full history stays in the cloud.
            if (auditLog.length > 500) auditLog = auditLog.slice(0, 500);
            localStorage.setItem('tally_mob_audit', JSON.stringify(auditLog));
            if (typeof renderAuditTrail === 'function'
                && document.getElementById('panelAuditTrail')
                && document.getElementById('panelAuditTrail').classList.contains('active')) {
                renderAuditTrail();
            }
            AUDIT_COL.doc(entry.id).set(entry).catch(err => console.error('Audit write failed:', err));
        } catch (e) { console.error('Audit log error:', e); }
    }


    // ---- Master records: one document each, same as transactions ----
    // Parties, stock items, accounts and the groups used to travel as whole
    // ARRAYS inside CLOUD_DOC. That made every edit a rewrite of the entire
    // list, so two devices editing two DIFFERENT records at roughly the
    // same moment each wrote their own full copy — and the slower write
    // silently erased the other person's change. Giving every record its
    // own document means editing one party can never touch another,
    // exactly as TXN_COL already does for vouchers.
    //
    // CLOUD_DOC keeps receiving the same fields it always did, but is now
    // only a mirror/backup — these collections are what actually gets read
    // back. Settings that aren't id-keyed records (refCounter, subLedgers,
    // userRoles) really are single shared values, so they stay on
    // CLOUD_DOC and are unaffected by any of this.
    const MASTER_SPECS = [
        { name: 'parties',            lsKey: 'tally_mob_parties',      get: () => parties,            set: v => { parties = v; } },
        { name: 'stockItems',         lsKey: 'tally_mob_stock',        get: () => stockItems,         set: v => { stockItems = v; } },
        { name: 'accounts',           lsKey: 'tally_mob_accounts',     get: () => accounts,           set: v => { accounts = v; } },
        { name: 'stockGroups',        lsKey: 'tally_mob_stockgroups',  get: () => stockGroups,        set: v => { stockGroups = v; } },
        { name: 'ledgerGroups',       lsKey: 'tally_mob_ledgergroups', get: () => ledgerGroups,       set: v => { ledgerGroups = v; } },
        { name: 'customVoucherTypes', lsKey: 'tally_mob_vouchertypes', get: () => customVoucherTypes, set: v => { customVoucherTypes = v; } },
        { name: 'seedLots',           lsKey: 'tally_mob_seedlots',     get: () => seedLots,           set: v => { seedLots = v; } },
        { name: 'dealerSchemes',      lsKey: 'tally_mob_dealerschemes', get: () => dealerSchemes,     set: v => { dealerSchemes = v; } },
        { name: 'dealerEntries',      lsKey: 'tally_mob_dealerentries', get: () => dealerEntries,     set: v => { dealerEntries = v; } }
    ];
    MASTER_SPECS.forEach(s => {
        s.ref = cloudDb.collection('sarvadharaniSeeds_' + s.name);
        s.bootstrapped = false;   // this collection has been read at least once
        s.lastSynced = new Map(); // id -> JSON of what we last confirmed saved
        s.reconciled = false;     // first snapshot has been handled
        s.emptyAtStart = null;    // was it empty on that first read?
        s.legacyFromMeta = null;  // the old CLOUD_DOC array, once read
    });

    let cloudBootstrapped = false;   // CLOUD_DOC has been read at least once
    let txnBootstrapped = false;     // TXN_COL has been read at least once
    let cloudPushTimer = null;
    let txnPushTimer = null;
    let masterPushTimer = null;

    // What we last confirmed is saved in TXN_COL, keyed by id (as a JSON
    // string of the row) — lets syncCloud() diff the in-memory list
    // against it and only write the rows that actually changed, instead
    // of re-uploading every voucher on every save.
    let lastSyncedTxnSnapshot = new Map();

    // Splits a batch of Firestore writes into chunks of at most 400 (the
    // hard limit is 500 ops per batch) so a large one-time migration or
    // bulk change can never silently fail from exceeding it.
    function commitInChunks(ops) {
        const CHUNK = 400;
        let chain = Promise.resolve();
        for (let i = 0; i < ops.length; i += CHUNK) {
            const slice = ops.slice(i, i + CHUNK);
            chain = chain.then(() => {
                const batch = cloudDb.batch();
                slice.forEach(op => op(batch));
                return batch.commit();
            });
        }
        return chain;
    }

    // Push current in-memory metadata (everything except transactions) to
    // Firestore (debounced so a burst of edits doesn't fire a write per
    // keystroke).
    //
    // IMPORTANT: this refuses to run until cloudBootstrapped is true —
    // i.e. until we've heard back from Firestore at least once. Without
    // this guard, a brand-new device (empty localStorage) could push its
    // empty starting state to the cloud and wipe out real data before its
    // very first read from Firestore had a chance to come back.
    function syncCloud() {
        if (!cloudBootstrapped) return;
        clearTimeout(cloudPushTimer);
        cloudPushTimer = setTimeout(() => {
            CLOUD_DOC.set({
                parties, stockItems, accounts,
                stockGroups, ledgerGroups, refCounter, subLedgers,
                customVoucherTypes, userRoles, lotResetAt, updatedAt: Date.now()
            }, { merge: true }).catch(err => console.error('Cloud sync failed:', err));
        }, 400);
        syncTxnsCloud();
        syncMastersCloud();
    }

    // Push only the master records that actually changed, one document per
    // record — same debounce-and-diff approach as syncTxnsCloud() above, so
    // editing a single party writes exactly one small document instead of
    // re-uploading every party, item and account.
    //
    // Each collection refuses to write until its own first read has come
    // back (s.bootstrapped), for the same reason syncCloud() waits on
    // cloudBootstrapped: a device that hasn't heard from Firestore yet
    // would otherwise push its empty starting state over real data.
    function syncMastersCloud() {
        clearTimeout(masterPushTimer);
        masterPushTimer = setTimeout(() => {
            MASTER_SPECS.forEach(s => {
                if (!s.bootstrapped) return;
                const rows = s.get() || [];
                const ops = [];
                const seenIds = new Set();

                rows.forEach(r => {
                    if (!r || r.id == null) return;
                    const id = String(r.id);
                    seenIds.add(id);
                    const json = JSON.stringify(r);
                    if (s.lastSynced.get(id) !== json) ops.push(batch => batch.set(s.ref.doc(id), r));
                });
                s.lastSynced.forEach((_, id) => {
                    if (!seenIds.has(id)) ops.push(batch => batch.delete(s.ref.doc(id)));
                });

                if (ops.length === 0) return;
                commitInChunks(ops).then(() => {
                    s.lastSynced = new Map(
                        (s.get() || []).filter(r => r && r.id != null).map(r => [String(r.id), JSON.stringify(r)])
                    );
                }).catch(err => console.error('Cloud sync failed:', err));
            });
        }, 400);
    }

    // Push only the transactions that changed since the last confirmed
    // sync — same debounce pattern as syncCloud(), but diffs against
    // lastSyncedTxnSnapshot first so a single new/edited/deleted voucher
    // becomes one small write instead of re-uploading the whole ledger.
    function syncTxnsCloud() {
        if (!txnBootstrapped) return;
        clearTimeout(txnPushTimer);
        txnPushTimer = setTimeout(() => {
            const ops = [];
            const seenIds = new Set();

            transactions.forEach(t => {
                const id = String(t.id);
                seenIds.add(id);
                const json = JSON.stringify(t);
                if (lastSyncedTxnSnapshot.get(id) !== json) {
                    ops.push(batch => batch.set(TXN_COL.doc(id), t));
                }
            });
            lastSyncedTxnSnapshot.forEach((_, id) => {
                if (!seenIds.has(id)) ops.push(batch => batch.delete(TXN_COL.doc(id)));
            });

            if (ops.length === 0) return;
            commitInChunks(ops).then(() => {
                lastSyncedTxnSnapshot = new Map(transactions.map(t => [String(t.id), JSON.stringify(t)]));
            }).catch(err => console.error('Cloud sync failed:', err));
        }, 400);
    }

    // Apply metadata that came from Firestore (this device's own confirmed
    // write, or a change made on another device) into memory + the local
    // cache, then redraw. Transactions are handled separately by
    // applyTxnChanges() below, via the TXN_COL listener.
    function applyCloudData(data) {
        if (!data) return;
        // The master arrays on this document are now only a mirror — the
        // per-record collections above are what's authoritative, and their
        // own listeners apply them. All we take from here is a copy to seed
        // those collections from, the one time they're still empty.
        MASTER_SPECS.forEach(s => {
            s.legacyFromMeta = Array.isArray(data[s.name]) ? data[s.name] : [];
        });

        // Genuinely single shared values (not id-keyed records), so these
        // stay on this document and are still read straight from it.
        refCounter = data.refCounter || { Payment: 0, Receipt: 0 };
        subLedgers = data.subLedgers || [];
        userRoles = data.userRoles || {};
        if (typeof data.lotResetAt === 'number' && data.lotResetAt > lotResetAt) {
            lotResetAt = data.lotResetAt;
            localStorage.setItem('sds_lot_reset_at', String(lotResetAt));
        }

        localStorage.setItem('tally_mob_refcounter', JSON.stringify(refCounter));
        localStorage.setItem('tally_mob_subledgers', JSON.stringify(subLedgers));
        localStorage.setItem('tally_mob_userroles', JSON.stringify(userRoles));

        if (typeof render === 'function') render();
    }

    // Applies incremental added/modified/removed changes from a master
    // collection's listener into the in-memory array + local cache.
    function applyMasterChanges(spec, docChanges) {
        const arr = (spec.get() || []).slice();
        docChanges.forEach(change => {
            const id = change.doc.id;
            const idx = arr.findIndex(r => r && String(r.id) === id);
            if (change.type === 'removed') {
                if (idx !== -1) arr.splice(idx, 1);
            } else {
                const data = change.doc.data();
                if (idx !== -1) arr[idx] = data; else arr.push(data);
            }
        });
        spec.set(arr);
        localStorage.setItem(spec.lsKey, JSON.stringify(arr));
        if (typeof render === 'function') render();
    }

    // Live listener per master collection — mirrors the TXN_COL listener:
    // the first non-empty read is treated as the authoritative full list,
    // and everything after that is applied as incremental changes.
    function startMasterListeners() {
        MASTER_SPECS.forEach(s => {
            s.ref.onSnapshot(snap => {
                if (snap.metadata.hasPendingWrites) { s.bootstrapped = true; return; }

                if (!s.reconciled) {
                    s.reconciled = true;
                    s.emptyAtStart = snap.empty;
                    // Empty may simply mean the one-time migration below
                    // hasn't run yet, so don't wipe the local cache for it.
                    if (!snap.empty) {
                        s.set(snap.docs.map(d => d.data()));
                        localStorage.setItem(s.lsKey, JSON.stringify(s.get()));
                        if (typeof render === 'function') render();
                    }
                } else {
                    applyMasterChanges(s, snap.docChanges());
                }
                s.lastSynced = new Map(snap.docs.map(d => [d.id, JSON.stringify(d.data())]));
                s.bootstrapped = true;
                maybeMigrateLegacyMasters();
            }, err => console.error('Cloud listener error:', err));
        });
    }

    // One-time seed of the per-record collections from the old arrays on
    // CLOUD_DOC, using the same shape as the transaction migration: only
    // runs for a collection that was still empty on its first read, only
    // ever writes the same ids with set() (never add()), so it's safe if
    // two devices happen to run it at once.
    let masterMigrationChecked = false;
    function maybeMigrateLegacyMasters() {
        if (masterMigrationChecked) return;
        // Wait until every collection has reported in AND the metadata
        // document has been read, so we never migrate on partial info.
        if (MASTER_SPECS.some(s => s.emptyAtStart === null || s.legacyFromMeta === null)) return;
        masterMigrationChecked = true;

        const ops = [];
        MASTER_SPECS.forEach(s => {
            if (!s.emptyAtStart) return; // already migrated by this or another device
            (s.legacyFromMeta || []).forEach(r => {
                if (r && r.id != null) ops.push(batch => batch.set(s.ref.doc(String(r.id)), r));
            });
        });
        if (ops.length === 0) return;

        console.warn(`Migrating ${ops.length} master record(s) to per-record cloud storage...`);
        commitInChunks(ops)
            .then(() => console.warn('Master data migration complete.'))
            .catch(err => console.error('Cloud sync failed:', err));
    }

    // Applies incremental added/modified/removed changes from the TXN_COL
    // listener into the in-memory array + local cache, then redraws.
    function applyTxnChanges(docChanges) {
        docChanges.forEach(change => {
            const id = change.doc.id;
            const idx = transactions.findIndex(t => String(t.id) === id);
            if (change.type === 'removed') {
                if (idx !== -1) transactions.splice(idx, 1);
            } else {
                const data = change.doc.data();
                if (idx !== -1) transactions[idx] = data; else transactions.push(data);
            }
        });
        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        if (typeof render === 'function') render();
    }

    // One-time migration from the old single-document design: the first
    // time this runs after both listeners below have reported in, if the
    // new transactions collection is still empty AND the old appData
    // document still has a legacy `transactions` array on it, copy every
    // row over as its own document, then remove the old array field.
    // Safe to run from more than one device at once — it only ever
    // re-writes the same rows with the same ids (set(), not add()), and
    // deleting an already-deleted field is a no-op.
    let legacyMigrationChecked = false;
    let legacyTxnsFromMeta = null;   // array once the metadata doc has been read, else null
    let txnCollectionEmptyAtStart = null; // boolean once TXN_COL has been read, else null
    function maybeMigrateLegacyTransactions() {
        if (legacyMigrationChecked) return;
        if (legacyTxnsFromMeta === null || txnCollectionEmptyAtStart === null) return;
        legacyMigrationChecked = true;
        if (!txnCollectionEmptyAtStart || legacyTxnsFromMeta.length === 0) return;

        console.warn(`Migrating ${legacyTxnsFromMeta.length} transaction(s) to per-voucher cloud storage...`);
        const ops = legacyTxnsFromMeta.map(t => (batch => batch.set(TXN_COL.doc(String(t.id)), t)));
        commitInChunks(ops).then(() => {
            return CLOUD_DOC.set({ transactions: firebase.firestore.FieldValue.delete() }, { merge: true });
        }).then(() => {
            console.warn('Migration to per-voucher cloud storage complete.');
        }).catch(err => console.error('Cloud sync failed:', err));
    }

    // Live listeners — fire immediately once signed in with whatever is
    // already saved, and again any time this device or ANY other device
    // (phone/laptop) changes the data. Only start after real Firebase Auth
    // confirms a signed-in user, so they line up with a Firestore rule
    // like `allow read, write: if request.auth != null`.
    let cloudListenerStarted = false;
    let txnFirstSnapshotReconciled = false;
    cloudAuth.onAuthStateChanged(user => {
        if (user && !cloudListenerStarted) {
            cloudListenerStarted = true;

            CLOUD_DOC.onSnapshot(snap => {
                if (!snap.exists) {
                    // Nothing in the cloud yet (genuinely first ever run) — mark
                    // bootstrapped FIRST, then seed the cloud with whatever this
                    // device already has.
                    cloudBootstrapped = true;
                    legacyTxnsFromMeta = [];
                    MASTER_SPECS.forEach(s => { s.legacyFromMeta = []; }); // no legacy arrays to migrate from
                    syncCloud();
                } else if (!snap.metadata.hasPendingWrites) {
                    // Confirmed server data (own write acknowledged, or a change
                    // pushed from another device) — safe to apply.
                    cloudBootstrapped = true;
                    const data = snap.data();
                    legacyTxnsFromMeta = Array.isArray(data.transactions) ? data.transactions : [];
                    applyCloudData(data);
                    ensureRoleBootstrap();
                } else {
                    cloudBootstrapped = true;
                }
                maybeMigrateLegacyTransactions();
                maybeMigrateLegacyMasters();
                hideDataLoadingBanner();
            }, err => console.error('Cloud listener error:', err));

            startMasterListeners();

            // Audit entries from every device. Ordered newest-first and
            // capped, since this collection only ever grows.
            AUDIT_COL.orderBy('at', 'desc').limit(500).onSnapshot(snap => {
                auditLog = snap.docs.map(d => d.data());
                localStorage.setItem('tally_mob_audit', JSON.stringify(auditLog));
                const p = document.getElementById('panelAuditTrail');
                if (p && p.classList.contains('active') && typeof renderAuditTrail === 'function') {
                    renderAuditTrail();
                }
            }, err => console.error('Audit listener error:', err));

            TXN_COL.onSnapshot(snap => {
                if (snap.metadata.hasPendingWrites) { txnBootstrapped = true; return; }

                if (!txnFirstSnapshotReconciled) {
                    // First read ever from this collection. If it already has
                    // data, treat it as the authoritative full list (replaces
                    // whatever was cached locally, clearing out any ghost rows
                    // left over from before this device's listener started —
                    // e.g. a voucher deleted on another device while this one
                    // was closed). If it's empty, leave the locally-cached
                    // transactions untouched for now — that emptiness may just
                    // mean the one-time migration below hasn't run yet.
                    txnFirstSnapshotReconciled = true;
                    txnCollectionEmptyAtStart = snap.empty;
                    if (!snap.empty) {
                        transactions = snap.docs.map(d => d.data());
                        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
                        if (typeof render === 'function') render();
                    }
                } else {
                    applyTxnChanges(snap.docChanges());
                }
                lastSyncedTxnSnapshot = new Map(snap.docs.map(d => [d.id, JSON.stringify(d.data())]));
                txnBootstrapped = true;
                maybeMigrateLegacyTransactions();
            }, err => console.error('Cloud listener error:', err));
        } else if (!user) {
            console.warn('Cloud sync waiting for authentication...');
        }
    });

    // The very first person ever to sign in (before any roles exist at
    // all) becomes admin automatically — after that, every other account
    // defaults to 'staff' explicitly and must be promoted by an admin.
    // This only runs once: as soon as userRoles has any entry, it does
    // nothing on subsequent logins.
    function ensureRoleBootstrap() {
        const email = cloudAuth.currentUser && cloudAuth.currentUser.email;
        if (!email) return;
        if (Object.keys(userRoles).length === 0) {
            userRoles[email] = 'admin';
            localStorage.setItem('tally_mob_userroles', JSON.stringify(userRoles));
            syncCloud();
        } else if (!(email in userRoles)) {
            userRoles[email] = 'staff';
            localStorage.setItem('tally_mob_userroles', JSON.stringify(userRoles));
            syncCloud();
        }
        if (typeof applyRolePermissions === 'function') applyRolePermissions();
    }

    function isAdmin() {
        const email = cloudAuth.currentUser && cloudAuth.currentUser.email;
        if (!email) return false;
        return userRoles[email] === 'admin';
    }

    function currentUserEmail() {
        return (cloudAuth.currentUser && cloudAuth.currentUser.email) || '';
    }


  
    // ================================================================
    // SYNC STATUS TOAST — a visible notice when cloud sync fails, so a
    // problem (e.g. Firestore silently rejecting a write because some
    // field ended up `undefined`) shows up immediately instead of only
    // surfacing much later as devices quietly drifting out of sync.
    //
    // This does NOT change how sync itself works: syncCloud(), the
    // Firestore .set()/.catch() calls, and the onSnapshot listener in the
    // Firebase block are completely untouched. Both of that block's error
    // paths already funnel through console.error('Cloud sync failed:', ...)
    // and console.error('Cloud listener error:', ...) — this just also
    // listens for those same two messages and raises a banner, while still
    // calling the browser's real console.error so logging behavior is
    // identical to before.
    // ================================================================
    (function () {
        const nativeConsoleError = console.error.bind(console);
        let toastTimer = null;

        console.error = function (...args) {
            nativeConsoleError(...args);
            const firstArg = args[0];
            if (typeof firstArg === 'string' && (
                firstArg.indexOf('Cloud sync failed') !== -1 ||
                firstArg.indexOf('Cloud listener error') !== -1
            )) {
                const errObj = args[1];
                const detail = errObj && (errObj.code || errObj.message) ? ` (${errObj.code || errObj.message})` : '';
                showSyncToast('error', "Cloud sync failed" + detail + " — your latest change may not have saved. This device will keep retrying.");
            }
        };

        window.showSyncToast = function (kind, message) {
            const el = document.getElementById('syncToast');
            const textEl = document.getElementById('syncToastText');
            if (!el || !textEl) return;
            textEl.innerText = message;
            el.classList.remove('sync-error', 'sync-recovered', 'sync-ok');
            const cls = (kind === 'recovered') ? 'sync-recovered' : (kind === 'ok') ? 'sync-ok' : 'sync-error';
            el.classList.add(cls);
            el.classList.add('show');
            clearTimeout(toastTimer);
            // Only genuine errors stay up until dismissed; both "recovered"
            // and plain "ok" confirmations are transient and self-clear.
            if (kind === 'recovered' || kind === 'ok') {
                toastTimer = setTimeout(() => el.classList.remove('show'), kind === 'ok' ? 3000 : 5000);
            }
        };

        window.dismissSyncToast = function () {
            const el = document.getElementById('syncToast');
            if (el) el.classList.remove('show');
            clearTimeout(toastTimer);
        };

        // If a sync error banner is showing and a later write succeeds,
        // let the person know the connection recovered rather than leaving
        // a stale-looking error banner on screen indefinitely.
        let lastSyncOk = true;
        window.addEventListener('online', () => {
            if (!lastSyncOk) {
                showSyncToast('recovered', 'Back online — syncing your changes now.');
                lastSyncOk = true;
            }
        });
        window.addEventListener('offline', () => {
            lastSyncOk = false;
            showSyncToast('error', "You're offline — changes are saved on this device and will sync once you're back online.");
            // Nothing more to wait for right now — the dashboard is showing
            // whatever's on this device, and the existing offline banner
            // above already says so, so leaving "Loading latest data…" up
            // too would just be a second, redundant notice for the same
            // fact. It comes back on its own next time the page loads.
            hideDataLoadingBanner();
        });
    })();

    // Attached to window (not scoped to the IIFE above) so it's callable
    // from the Firestore onSnapshot handler wherever that's defined, the
    // same way window.showSyncToast is exposed for cross-scope use.
    window.hideDataLoadingBanner = function () {
        const el = document.getElementById('dataLoadingBanner');
        if (el) el.remove();
    };

    let parties = JSON.parse(localStorage.getItem('tally_mob_parties')) || [];  
    let stockItems = JSON.parse(localStorage.getItem('tally_mob_stock')) || [];  
    let transactions = JSON.parse(localStorage.getItem('tally_mob_db')) || [];  
    let accounts = JSON.parse(localStorage.getItem('tally_mob_accounts')) || [];
    let stockGroups = JSON.parse(localStorage.getItem('tally_mob_stockgroups')) || [];
    // Seed lots: a lot groups raw seed of ONE variety bought from several
    // growers, because drying and processing happen per lot rather than per
    // purchase. Lot numbers are assigned by the plant, not by SSCA.
    let seedLots = JSON.parse(localStorage.getItem('tally_mob_seedlots')) || [];
    // Dealer scheme: the month-% table (one record) and the dealer / return /
    // company-paid-adjustment records. See the DEALER SCHEME section.
    let dealerSchemes = JSON.parse(localStorage.getItem('tally_mob_dealerschemes')) || [];
    let dealerEntries = JSON.parse(localStorage.getItem('tally_mob_dealerentries')) || [];
    let ledgerGroups = JSON.parse(localStorage.getItem('tally_mob_ledgergroups')) || [];
    let refCounter = JSON.parse(localStorage.getItem('tally_mob_refcounter')) || { Payment: 0, Receipt: 0 };
    let subLedgers = JSON.parse(localStorage.getItem('tally_mob_subledgers')) || [];
    let customVoucherTypes = JSON.parse(localStorage.getItem('tally_mob_vouchertypes')) || [];
    let userRoles = JSON.parse(localStorage.getItem('tally_mob_userroles')) || {};
    let currentVoucherItems = [];

    // Seed the three default sale/purchase categories the first time only.
    if (localStorage.getItem('tally_mob_subledgers') === null) {
        subLedgers = ['Fertiliser', 'Seeds', 'Pesticides'];
        localStorage.setItem('tally_mob_subledgers', JSON.stringify(subLedgers));
        syncCloud();
    }

    // Seed sensible Tally-style default groups the very first time the app
    // runs (key never existed yet) — never re-seeds if the user later empties
    // their group lists on purpose.
    if (localStorage.getItem('tally_mob_stockgroups') === null) {
        stockGroups = [{ id: Date.now(), name: 'Primary' }];
        localStorage.setItem('tally_mob_stockgroups', JSON.stringify(stockGroups));
        syncCloud();
    }
    if (localStorage.getItem('tally_mob_ledgergroups') === null) {
        const base = Date.now();
        ledgerGroups = [
            { id: base + 1, name: 'Capital Account', nature: 'Liabilities' },
            { id: base + 2, name: 'Current Liabilities', nature: 'Liabilities' },
            { id: base + 3, name: 'Current Assets', nature: 'Assets' },
            { id: base + 4, name: 'Bank Accounts', nature: 'Assets' },
            { id: base + 5, name: 'Cash-in-Hand', nature: 'Assets' },
            { id: base + 6, name: 'Sundry Debtors', nature: 'Assets' },
            { id: base + 7, name: 'Sundry Creditors', nature: 'Liabilities' },
            { id: base + 8, name: 'Sales Account', nature: 'Income' },
            { id: base + 9, name: 'Purchase Account', nature: 'Expenses' },
            { id: base + 10, name: 'Direct Expenses', nature: 'Expenses' },
            { id: base + 11, name: 'Indirect Expenses', nature: 'Expenses' },
            { id: base + 12, name: 'Duties & Taxes', nature: 'Liabilities' }
        ];
        localStorage.setItem('tally_mob_ledgergroups', JSON.stringify(ledgerGroups));
        syncCloud();
    }

    function getStockGroupName(id) {
        const g = stockGroups.find(s => s.id == id);
        return g ? g.name : 'Uncategorized';
    }

    // Stock Summary — filterable by category (stock group) via the
    // dropdown on that panel, and paginated like every other list. The
    // dropdown itself is rebuilt from the CURRENT stockGroups every call,
    // so a newly-added category (e.g. "Pesticides") shows up immediately
    // without needing a page reload, and the previously-selected filter
    // is preserved across re-renders rather than silently resetting.
    function onStockSoldPeriodChange() {
        const wrap = document.getElementById('stockSoldCustomWrap');
        if (wrap) wrap.style.display =
            (document.getElementById('stockSoldPeriod').value === 'custom') ? 'flex' : 'none';
        pageStateFor('stockSummary').page = 1;
        renderStockSummary();
    }

    // Quantity sold per item, from every Sales voucher whose date falls in
    // the selected range. Computed once per render and looked up per row,
    // rather than re-scanning every transaction for every item.
    function soldQtyByItemInRange(range) {
        const sold = {};   // itemId -> { qty, value }
        transactions.forEach(t => {
            if (t.type !== 'Sales' || !inRange(t.date, range) || !Array.isArray(t.items)) return;
            t.items.forEach(it => {
                if (it.itemId == null) return;
                if (!sold[it.itemId]) sold[it.itemId] = { qty: 0, value: 0 };
                sold[it.itemId].qty += (it.qty || 0);
                sold[it.itemId].value += (it.qty || 0) * (it.inclRate || 0);
            });
        });
        return sold;
    }

    function renderStockSummary() {
        const filterSelect = document.getElementById('stockGroupFilter');
        if (!filterSelect) return; // panel not in the DOM yet on first load
        const previousSelection = filterSelect.value;
        const groupsInUse = [...new Set(stockItems.map(i => i.groupId).filter(Boolean).map(String))];
        filterSelect.innerHTML = '<option value="">All Categories</option>'
            + stockGroups
                .filter(g => groupsInUse.includes(String(g.id)))
                .map(g => `<option value="${g.id}">${escapeHtml(g.name)}</option>`).join('')
            + (stockItems.some(i => !i.groupId) ? '<option value="__uncategorized__">Uncategorized</option>' : '');
        // Restore whatever was selected before this rebuild, as long as it's still a valid option.
        if ([...filterSelect.options].some(o => o.value === previousSelection)) {
            filterSelect.value = previousSelection;
        }

        const selectedGroup = filterSelect.value;
        let filteredItems = !selectedGroup
            ? stockItems
            : selectedGroup === '__uncategorized__'
                ? stockItems.filter(i => !i.groupId)
                : stockItems.filter(i => i.groupId == selectedGroup);

        // Hide zero-stock items unless asked for. Negative quantities are
        // deliberately kept even in "in stock only" mode — an oversold item
        // is a problem to notice, not clutter to hide.
        // Alphabetical by item name, for the same reason.
        filteredItems = [...filteredItems].sort((a, b) =>
            String(a.name || '').localeCompare(String(b.name || ''), 'en', { sensitivity: 'base' }));

        const zeroSel = document.getElementById('stockZeroFilter');
        const showZeros = zeroSel && zeroSel.value === 'all';
        const hiddenZeroCount = showZeros ? 0
            : filteredItems.filter(i => (Number(i.qty) || 0) === 0).length;
        if (!showZeros) filteredItems = filteredItems.filter(i => (Number(i.qty) || 0) !== 0);

        // Sold-in-period: a separate, optional column. "All Time" hides it
        // entirely rather than showing lifetime sales, since that number
        // would just restate what the report already isn't about.
        const soldPeriodSel = document.getElementById('stockSoldPeriod');
        const soldPeriodVal = soldPeriodSel ? soldPeriodSel.value : '';
        const showSold = !!soldPeriodVal;
        const soldColHead = document.getElementById('stockSoldColHead');
        if (soldColHead) soldColHead.style.display = showSold ? '' : 'none';
        const soldRange = showSold
            ? periodRange(soldPeriodVal, document.getElementById('stockSoldFrom').value,
                          document.getElementById('stockSoldTo').value)
            : null;
        const soldMap = showSold ? soldQtyByItemInRange(soldRange) : {};

        const stockBody = document.getElementById('stockSummaryBody');
        stockBody.innerHTML = '';

        const zeroNoteEl = document.getElementById('stockZeroNote');
        if (zeroNoteEl) {
            zeroNoteEl.innerText = hiddenZeroCount > 0
                ? `${hiddenZeroCount} item${hiddenZeroCount === 1 ? '' : 's'} with zero stock hidden \u2014 choose "Include zero-stock items" to see them.`
                : '';
            zeroNoteEl.style.display = hiddenZeroCount > 0 ? 'block' : 'none';
        }

        if (filteredItems.length === 0) {
            const emptyMsg = (!showZeros && hiddenZeroCount > 0)
                ? 'Nothing currently in stock in this category.'
                : 'No items in this category.';
            stockBody.innerHTML = `<tr><td colspan="${showSold ? 8 : 7}" style="text-align:center; color:var(--text-muted);">${emptyMsg}</td></tr>`;
        } else {
            const pageRows = paginateRows('stockSummary', filteredItems);
            pageRows.forEach(i => {
                const totalVal = i.qty * i.rate;
                const isOversold = i.qty < 0;
                const qtyColor = isOversold ? 'var(--danger)' : (i.qty < 5 ? 'var(--danger)' : 'var(--success)');
                const qtyDisplay = isOversold
                    ? `${i.qty} ${escapeHtml(i.uom)} <span style="font-size:0.68rem; font-weight:normal; background:var(--danger); color:#fff; padding:1px 6px; border-radius:4px; margin-left:4px;">Oversold</span>`
                    : `${i.qty} ${escapeHtml(i.uom)}`;
                const sold = soldMap[i.id];
                const soldCell = showSold
                    ? `<td style="font-family:'JetBrains Mono',monospace;">${sold ? `${sold.qty} ${escapeHtml(i.uom)}` : '\u2014'}</td>`
                    : '';
                stockBody.insertAdjacentHTML('beforeend', `
                    <tr>
                        <td onclick="viewStockItem(${i.id})" style="cursor:pointer;" title="View item summary"><strong>${escapeHtml(i.name)}</strong></td>
                        <td><span class="group-badge${i.groupId ? '' : ' muted'}">${escapeHtml(getStockGroupName(i.groupId))}</span></td>
                        <td>${escapeHtml(i.hsn)}</td>
                        <td onclick="viewStockItem(${i.id})" style="cursor:pointer; color:${qtyColor}"><strong>${qtyDisplay}</strong></td>
                        ${soldCell}
                        <td>\u20B9${i.rate.toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>
                        <td>\u20B9${totalVal.toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>
                        <td style="display:flex; gap:6px;">
                            <button onclick="editItem(${i.id})" style="padding:4px 10px; font-size:0.75rem; width:auto;">Edit</button>
                            <button onclick="deleteItem(${i.id})" class="btn-danger" style="padding:4px 10px; font-size:0.75rem;">Delete</button>
                        </td>
                    </tr>
                `);
            });
        }
        renderPaginationControls('stockSummary', filteredItems.length, renderStockSummary);

        // Total sold across ALL items matching the current Category filter
        // — computed over every matching item, not just the page on screen,
        // so it doesn't change as you page through. Shown as a rupee value
        // rather than a quantity, since Bags and Pcs and Kg can't be added
        // into one meaningful number.
        const summaryEl = document.getElementById('stockSoldSummary');
        if (summaryEl) {
            if (!showSold) {
                summaryEl.style.display = 'none';
            } else {
                let itemsWithSales = 0, totalSoldValue = 0;
                filteredItems.forEach(i => {
                    const s = soldMap[i.id];
                    if (s && s.qty > 0) { itemsWithSales++; totalSoldValue += s.value; }
                });
                summaryEl.innerText = itemsWithSales === 0
                    ? 'No sales in this period for the items shown.'
                    : `${itemsWithSales} item${itemsWithSales === 1 ? '' : 's'} sold in this period \u00b7 `
                      + `Total sold value: \u20B9${totalSoldValue.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
                summaryEl.style.display = 'block';
            }
        }
    }
    function getLedgerGroupName(id) {
        const g = ledgerGroups.find(l => l.id == id);
        return g ? g.name : 'Uncategorized';
    }

    // Indian financial year label (1 Apr - 31 Mar), e.g. "25-26" for any
    // date between 1 Apr 2025 and 31 Mar 2026. Parsed at noon to avoid any
    // timezone edge case shifting the date across midnight.
    function financialYearLabel(dateStr) {
        const d = dateStr ? new Date(dateStr + 'T12:00:00') : new Date();
        let startYear = d.getFullYear();
        if (d.getMonth() < 3) startYear -= 1; // Jan/Feb/Mar belong to the FY that started the previous April
        return String(startYear).slice(-2) + '-' + String(startYear + 1).slice(-2);
    }

    function nextRefNo(type, dateStr) {
        return nextVoucherNo(type, type === 'Receipt' ? 'RCPT' : 'PYMT', null, dateStr);
    }

    // Every record's id is Date.now(). That doubles as the record's
    // creation timestamp (printed invoices show it as the time of issue),
    // so the value has to stay a real millisecond figure — but plain
    // Date.now() is NOT guaranteed unique: anything created inside the
    // same millisecond gets an identical id. That matters because each
    // transaction is stored in the cloud under its id as the document
    // key, so a duplicate id doesn't just confuse a lookup — the second
    // voucher silently overwrites the first and is gone.
    //
    // This keeps the timestamp meaning intact and simply steps forward a
    // millisecond at a time until it finds a value nothing else in that
    // collection is already using. The shift is at most a few ms, far too
    // small to change the printed time.
    function newId(collection) {
        let id = Date.now();
        if (Array.isArray(collection)) {
            while (collection.some(r => r && r.id == id)) id++;
        }
        return id;
    }

    // Sequential, gap-free, financial-year-aware numbering for every
    // voucher type — required for GST tax invoices (no repeats, no gaps
    // within a year), automatically resets to 1 at the start of each new
    // financial year (1 April), and branded "SDS" (Sarvadharani Seeds).
    // Each "key" + financial-year combination gets its own independent
    // counter stored in refCounter, e.g. Sales_25-26, Sales_26-27, ...
    // Format: SDS/25-26/INV/0001
    function nextVoucherNo(key, prefix, pad, dateStr) {
        const fy = financialYearLabel(dateStr);
        const counterKey = key + '_' + fy;
        const padLen = pad || 4;
        const seriesPrefix = `SDS/${fy}/${prefix}/`;

        // The local counter alone isn't safe to trust blindly — on a
        // multi-device/cloud-synced setup it can drift behind what's
        // actually been posted (another device posted moments before this
        // one's sync caught up, or a delete/renumber shifted things), and
        // handing out its raw "next" value can collide with a number that
        // already exists. So cross-check against every invNo currently in
        // this exact series (same financial year + prefix) and skip past
        // any that are already taken, guaranteeing whatever we return here
        // is genuinely free right now.
        const used = new Set();
        transactions.forEach(t => {
            if (t.invNo && t.invNo.indexOf(seriesPrefix) === 0) {
                const n = parseInt(t.invNo.slice(seriesPrefix.length), 10);
                if (!isNaN(n)) used.add(n);
            }
        });

        let candidate = (refCounter[counterKey] || 0) + 1;
        while (used.has(candidate)) candidate++;

        refCounter[counterKey] = candidate;
        localStorage.setItem('tally_mob_refcounter', JSON.stringify(refCounter));
        syncCloud();
        return seriesPrefix + String(candidate).padStart(padLen, '0');
    }

    // The refCounter key nextVoucherNo() would have used to create this
    // exact voucher, reconstructed from the voucher itself. Needed so a
    // deletion can step the right counter back down (see below).
    function voucherCounterKeyOf(t) {
        if (t.customVoucherTypeId) return 'custom_' + t.customVoucherTypeId;
        if (t.type === 'Purchase') return t.rawPurchase ? 'RawPurchase' : 'Purchase';
        return t.type; // Sales, RawPurchase, Payment, Receipt, DeliveryNote,
                        // Journal, Conversion, OptionalSales, OptionalPurchase
    }

    // Closes the gap a deleted voucher leaves behind, so every series (one
    // financial year + one prefix, e.g. SDS/26-27/INV) stays a clean,
    // unbroken 1, 2, 3, ... run with nothing missing — every voucher
    // AFTER the deleted one in that same series steps its number down by
    // one, and the counter that hands out the next NEW number for that
    // series steps back down to match, so the next voucher posted picks
    // up right where the shifted numbers now leave off.
    //
    // Call this with the voucher's own data captured BEFORE removing it
    // from the transactions array (it only needs txn.invNo and enough of
    // txn itself for voucherCounterKeyOf() — it doesn't touch the array
    // membership itself).
    function renumberSeriesAfterDelete(deletedTxn) {
        const m = /^SDS\/([^/]+)\/([^/]+)\/(\d+)$/.exec(deletedTxn && deletedTxn.invNo || '');
        if (!m) return; // not the standard auto-numbered pattern — nothing to shift
        const fy = m[1], prefix = m[2], deletedNum = parseInt(m[3], 10), pad = m[3].length;

        const affected = transactions
            .map(t => {
                const mm = /^SDS\/([^/]+)\/([^/]+)\/(\d+)$/.exec(t.invNo || '');
                if (!mm || mm[1] !== fy || mm[2] !== prefix) return null;
                const num = parseInt(mm[3], 10);
                return num > deletedNum ? { t, num } : null;
            })
            .filter(Boolean)
            .sort((a, b) => a.num - b.num); // shift lowest-first so numbers never collide mid-shift

        if (affected.length === 0 && !(voucherCounterKeyOf(deletedTxn) + '_' + fy in refCounter)) return;

        affected.forEach(({ t, num }) => {
            t.invNo = `SDS/${fy}/${prefix}/` + String(num - 1).padStart(pad, '0');
            // Payment/Receipt/Journal vouchers keep a plain-text snapshot of
            // the invoice number they're settling (refInvoiceNo) alongside
            // the real link (refInvoiceId). The line above just changed
            // this invoice's number, so every voucher pointing at it by ID
            // needs that snapshot refreshed too — otherwise it keeps
            // displaying a number that no longer belongs to anything.
            transactions.forEach(other => {
                if (other.refInvoiceId == t.id) other.refInvoiceNo = t.invNo;
            });
        });

        const counterKey = voucherCounterKeyOf(deletedTxn) + '_' + fy;
        if (refCounter[counterKey] !== undefined) {
            refCounter[counterKey] = Math.max(0, refCounter[counterKey] - 1);
            localStorage.setItem('tally_mob_refcounter', JSON.stringify(refCounter));
        }
    }

    // Repairs an invoice number that's ALREADY duplicated in the live data
    // — something nextVoucherNo() now prevents from happening again, but
    // can't undo for vouchers that were saved before that fix went in.
    // Two vouchers with the identical number is exactly the bug behind the
    // "Fix numbering" button on the Invoice Number Gap Check screen.
    //
    // The oldest voucher (earliest id) keeps the number as-is. Every other
    // voucher sharing it is moved, one at a time, to the next number in
    // that series nothing is currently using — the same "skip past what's
    // taken" search nextVoucherNo() itself does, so the result can never
    // collide with anything else, including a different duplicate elsewhere
    // in the same series being fixed in the same pass.
    function resolveDuplicateInvoiceNumber(fy, prefix, num) {
        if (!isAdmin() && !hasPermission('editVoucher')) return alert("Only an admin, or a user with 'Edit a voucher' turned on, can fix a duplicate invoice number.");
        const seriesPrefix = `SDS/${fy}/${prefix}/`;
        const matches = transactions.filter(t => {
            if (!t.invNo || t.invNo.indexOf(seriesPrefix) !== 0) return false;
            return parseInt(t.invNo.slice(seriesPrefix.length), 10) === num;
        });
        if (matches.length < 2) { renderInvoiceGapCheck(); return; } // already resolved elsewhere (e.g. another device)

        const pad = matches[0].invNo.length - seriesPrefix.length;
        matches.sort((a, b) => (a.id || 0) - (b.id || 0)); // oldest keeps the number
        const keptInvNo = matches[0].invNo;

        const used = new Set();
        transactions.forEach(t => {
            if (t.invNo && t.invNo.indexOf(seriesPrefix) === 0) {
                const n = parseInt(t.invNo.slice(seriesPrefix.length), 10);
                if (!isNaN(n)) used.add(n);
            }
        });

        matches.slice(1).forEach(t => {
            let candidate = num + 1;
            while (used.has(candidate)) candidate++;
            used.add(candidate);
            t.invNo = seriesPrefix + String(candidate).padStart(pad, '0');

            // Keep that voucher type's own counter ahead of whatever we
            // just handed out, so the next NEW voucher of this type
            // doesn't wander back into a number just assigned here.
            const ck = voucherCounterKeyOf(t) + '_' + fy;
            refCounter[ck] = Math.max(refCounter[ck] || 0, candidate);

            // Same stale-reference issue as renumberSeriesAfterDelete:
            // a Payment/Receipt/Journal linked by ID keeps a plain-text
            // copy of the number it's settling, which needs refreshing now
            // that this voucher's real number just changed.
            transactions.forEach(other => {
                if (other.refInvoiceId == t.id) other.refInvoiceNo = t.invNo;
            });
        });

        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        localStorage.setItem('tally_mob_refcounter', JSON.stringify(refCounter));
        syncCloud();
        render();
        renderInvoiceGapCheck();
        alert(`Fixed. ${keptInvNo} now belongs to one voucher; the other${matches.length - 1 === 1 ? '' : 's'} ${matches.length - 1 === 1 ? 'has' : 'have'} been moved to the next free number${matches.length - 1 === 1 ? '' : 's'} in that series.`);
    }

    // Outstanding still due on a Sales/Purchase invoice (grandTotal minus
    // all cash vouchers linked to it).
    function invoiceOutstanding(txn) {
        const settled = transactions
            .filter(t => t.refInvoiceId == txn.id)
            .reduce((a, c) => a + c.grandTotal, 0);
        return Math.max(0, txn.grandTotal - settled);
    }

    // ---- Invoices panel ----
    let invoiceFilter = 'unpaid';

    function setInvoiceFilter(f) {
        invoiceFilter = f;
        document.querySelectorAll('#invTabs .inv-tab').forEach(b => {
            b.classList.toggle('active', b.dataset.invfilter === f);
        });
        // Jumping filters while on page 3 of the previous one would land on
        // an empty page, so reset to the first page on every switch.
        pageStateFor('invoicesList').page = 1;
        renderInvoicesList();
    }

    // Entry point from the two dashboard cards. Pending to Receive and
    // Pending to Pay both land on the Invoices list, pre-set to the right
    // side of the books and filtered to what's actually outstanding \u2014
    // which is the question the card was answering in the first place.
    function openInvoicesFor(kind) {
        openPanel('panelInvoices');
        const kindSel = document.getElementById('invKind');
        const periodSel = document.getElementById('invPeriod');
        if (kindSel) kindSel.value = kind;
        // A dashboard figure counts everything outstanding regardless of
        // date, so the list has to match it or the totals won't agree.
        if (periodSel) periodSel.value = 'all';
        pageStateFor('invoicesList').page = 1;
        onInvoicePeriodChange();
        setInvoiceFilter('unpaid');
    }

    function onInvoiceKindChange() {
        pageStateFor('invoicesList').page = 1;
        renderInvoicesList();
    }

    function onInvoicePeriodChange() {
        document.getElementById('invCustomWrap').style.display =
            (document.getElementById('invPeriod').value === 'custom') ? 'block' : 'none';
        pageStateFor('invoicesList').page = 1;
        renderInvoicesList();
    }

    // Same "stay in sync with whatever categories actually exist" approach
    // as populateGstSubLedgerOptions() — reused here rather than a fixed
    // Seeds/Fertiliser/Pesticides list, so it stays correct if categories
    // are ever renamed or added to.
    function populateInvoiceCategoryOptions() {
        const sel = document.getElementById('invCategory');
        if (!sel) return;
        const keep = sel.value;
        sel.innerHTML = '<option value="">All Categories</option>'
            + subLedgers.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
        if (keep && subLedgers.includes(keep)) sel.value = keep;
    }

    function onInvoiceCategoryChange() {
        pageStateFor('invoicesList').page = 1;
        renderInvoicesList();
    }

    function renderInvoicesList() {
        const list = document.getElementById('invoicesList');
        const summary = document.getElementById('invoicesSummary');
        if (!list) return;

        const kind = document.getElementById('invKind').value;   // 'Sales' | 'Purchase'
        const range = periodRange(document.getElementById('invPeriod').value,
                                  document.getElementById('invFrom').value,
                                  document.getElementById('invTo').value);
        populateInvoiceCategoryOptions();
        const categoryFilter = document.getElementById('invCategory').value;

        // Newest first, with how much is still owed on each — reusing
        // invoiceOutstanding() so this list can never disagree with the
        // figures shown elsewhere in the app.
        const all = transactions
            // Cancelled placeholders carry no value and nothing is owed on
            // them — listing them here would just add zero-value noise to a
            // screen that exists to show what still needs paying.
            .filter(t => (t.type === kind || (kind === 'Purchase' && t.type === 'RawPurchase')) && !t.cancelled && inRange(t.date, range)
                         && (!categoryFilter || t.subLedger === categoryFilter))
            .map(t => {
                const due = invoiceOutstanding(t);
                const total = Number(t.grandTotal) || 0;
                const received = Math.max(0, total - due);
                let status;
                if (due <= 0.004) status = 'paid';           // tolerance for float dust
                else if (received > 0.004) status = 'partial';
                else status = 'unpaid';
                return { txn: t, total, due, received, status };
            })
            .sort((a, b) => String(b.txn.date).localeCompare(String(a.txn.date)) || (b.txn.id - a.txn.id));

        const rows = (invoiceFilter === 'all') ? all : all.filter(r => r.status === invoiceFilter);

        const isPurchase = (kind === 'Purchase');
        const totalDue = rows.reduce((s, r) => s + r.due, 0);
        summary.innerText = rows.length === 0
            ? ''
            : `${rows.length} ${isPurchase ? 'purchase' : 'invoice'}${rows.length === 1 ? '' : 's'}`
              + (totalDue > 0.004 ? ` \u00b7 \u20B9${money(totalDue)} still ${isPurchase ? 'to pay' : 'due'}` : '');

        if (rows.length === 0) {
            const noun = isPurchase ? 'purchases' : 'invoices';
            const msg = invoiceFilter === 'unpaid' ? `No unpaid ${noun} \u2014 everything is settled.`
                      : invoiceFilter === 'partial' ? `No part-paid ${noun}.`
                      : invoiceFilter === 'paid' ? `No fully-paid ${noun} yet.`
                      : `No ${isPurchase ? 'purchase' : 'sales'} ${isPurchase ? 'vouchers' : 'invoices'} in this period.`;
            list.innerHTML = `<div style="text-align:center; color:var(--text-muted); padding:26px 0;">${msg}</div>`;
            renderPaginationControls('invoicesList', 0, renderInvoicesList);
            return;
        }

        const pageRows = paginateRows('invoicesList', rows);
        list.innerHTML = pageRows.map(r => {
            const t = r.txn;
            const badge = r.status === 'paid' ? 'paid' : r.status === 'partial' ? 'partial' : 'unpaid';
            const label = r.status === 'paid' ? 'PAID' : r.status === 'partial' ? 'PARTIAL' : 'UNPAID';
            const dueLine = r.status === 'paid'
                ? (isPurchase ? 'Fully paid' : 'Fully received')
                : (r.received > 0.004
                    ? `${isPurchase ? 'Paid' : 'Received'} \u20B9${money(r.received)} \u00b7 Due <b style="color:var(--danger);">\u20B9${money(r.due)}</b>`
                    : `Due <b style="color:var(--danger);">\u20B9${money(r.due)}</b>`);
            return `
                <div class="inv-card tappable" onclick="openInvoiceFromList(${t.id})" title="Open invoice">
                    <div class="r1">
                        <span class="who">${escapeHtml(t.partyName || t.accountName || 'Retail Sale')}</span>
                        <span class="amt">\u20B9${money(r.total)}</span>
                    </div>
                    <div class="r2">
                        <span class="meta">${escapeHtml(t.invNo || '')} \u00b7 ${escapeHtml(t.date || '')}${t.type === 'RawPurchase' ? ' \u00b7 Raw purchase' : ''}</span>
                        <span class="inv-badge ${badge}">${label}</span>
                    </div>
                    <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
                        <div class="due">${dueLine}</div>
                        ${(kind === 'Sales' && t.partyId && r.due > 0.001) ? `<button type="button" class="btn-success" style="width:auto; min-height:0; height:auto; padding:3px 12px; font-size:0.6rem; font-weight:700; letter-spacing:0.03em; line-height:1.3; border-radius:20px;" onclick="event.stopPropagation(); sendSmsReminder(${t.partyId})" aria-label="Send SMS reminder" title="Send SMS reminder"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="display:block;"><path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></button>` : ''}
                    </div>
                    ${(isPurchase && transportOf(t.id) > 0) ? `<div class="inv-narr">Transport paid by us \u20B9${money(transportOf(t.id))} (not in this bill)</div>` : ''}
                    ${t.narration ? `<div class="inv-narr">${escapeHtml(t.narration)}</div>` : ''}
                </div>`;
        }).join('');

        renderPaginationControls('invoicesList', rows.length, renderInvoicesList);
    }

    // A fully-paid invoice has nothing to add, so it just opens to view;
    // anything still owing goes straight to the edit screen with the Add
    // Payment row already open and the outstanding balance pre-filled.
    // Tapping a row opens the invoice to view. It used to jump straight
    // into the edit screen with Add Payment expanded, which meant a tap
    // meant to just LOOK at an invoice landed you in an editing state.
    function openInvoiceFromList(txnId) {
        const txn = transactions.find(t => t.id == txnId);
        if (!txn) return;
        printInvoice(txnId);
    }

    // ================= SEED PROCESSING =================
    let editingSeedLotId = null;

    function lotById(id) { return seedLots.find(l => l.id == id); }

    // Maximum lot size by crop category, per Indian Minimum Seed
    // Certification Standards. Exceeding the cap means the output legally
    // has to be split into a separate lot number, so the app tracks it
    // rather than leaving it to be discovered at inspection.
    const LOT_MAX_KG = { LARGE: 20000, SMALL: 10000, MAIZE: 40000 };

    function lotMaxQtl(lot) {
        if (!lot) return null;
        if (lot.cropCat === 'CUSTOM') {
            const kg = Number(lot.customMaxKg) || 0;
            return kg > 0 ? kg / 100 : null;
        }
        // An unrecognised category must not mean "unlimited" — a lot size
        // cap is a certification requirement, so fall back to the strictest
        // common standard rather than silently enforcing nothing.
        const kg = LOT_MAX_KG[lot.cropCat] || LOT_MAX_KG.LARGE;
        return kg / 100;
    }

    // How full a lot is, in quintals, plus a status the UI can colour by.
    function lotCapacity(lotId) {
        const lot = lotById(lotId);
        const maxQtl = lotMaxQtl(lot);
        const used = lotRawQty(lotId);
        if (maxQtl == null) return { used, maxQtl: null, pct: null, state: 'none' };
        const pct = (used / maxQtl) * 100;
        const state = pct > 100 ? 'over' : (pct >= 90 ? 'near' : 'ok');
        return { used, maxQtl, pct, state, remaining: maxQtl - used };
    }

    // Lot number: SDS/<VARIETY>/<MM-YYYY>/<NNN>
    // The running number is per VARIETY and keeps climbing \u2014 it does not
    // restart each month. Only the month/year part changes, so a lot opened
    // in September after two August lots reads .../09-2026/003.
    // Words that describe the RAW material, not the variety. The lot number
    // ends up printed on the finished seed bag, so "DHARANI-RAW" would be
    // wrong there — the bag holds cleaned seed, not raw. Stripped
    // automatically, and the code stays editable for anything unusual.
    const LOT_CODE_STRIP = /\b(RAW|UNPROCESSED|UNCLEANED|PADDY|SEED|SEEDS|\d+(?:\.\d+)?\s*KGS?)\b/g;

    // Running number at the end of a lot number (…/12-2026/002 -> 2). Sorting
    // by the whole string would put 01-2027 before 12-2026.
    function lotSeq(l) {
        const m = String(l.lotNo || '').match(/\/(\d+)\s*$/);
        return m ? parseInt(m[1], 10) : 0;
    }

    function varietyCode(variety) {
        let s = String(variety || '')
            .toUpperCase()
            .replace(/[^A-Z0-9\s-]/g, '')   // drop punctuation the number can't carry
            .replace(LOT_CODE_STRIP, ' ')
            .trim()
            .replace(/\s+/g, '-')
            .replace(/^-+|-+$/g, '');
        // If stripping removed everything (variety was literally "Raw Seed"),
        // fall back to the original so the number is never blank.
        if (!s) {
            s = String(variety || '').toUpperCase()
                .replace(/[^A-Z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
        }
        return s;
    }

    // Financial year (Apr-Mar) a lot belongs to, from its opened date, else from the
    // month-year inside its number. Returns the starting calendar year, or null.
    // Lot serial restarts only when an admin taps "Reset lot numbers". Lot ids are
    // creation timestamps, so a lot created after the reset has id > lotResetAt and
    // counts in the new series; older lots keep their numbers.
    let lotResetAt = parseInt(localStorage.getItem('sds_lot_reset_at'), 10) || 0;
    function lotFyStart(l) { return Number(l.id) > lotResetAt ? 1 : 0; }   // which series a lot belongs to

    async function resetLotNumbers() {
        if (!isAdmin()) return alert('Only an admin can reset lot numbers.');
        if (!(await confirmAsync('Reset lot numbers?\n\nThe next lot you create will be numbered 001 again. Existing lots keep their current numbers.', { okText: 'Reset to 001', danger: false }))) return;
        lotResetAt = Date.now();
        localStorage.setItem('sds_lot_reset_at', String(lotResetAt));
        syncCloud();
        autoFillLotNo();
        alert('Done. The next lot will be numbered 001.');
    }

    function nextLotNumberFor(variety, dateStr) {
        const code = varietyCode(variety);
        if (!code) return '';
        // An unparseable date used to yield "NaN-NaN" in the middle of the
        // lot number — which then gets printed on the bags. Fall back to
        // today rather than produce a corrupt identifier.
        let d = dateStr ? new Date(dateStr + 'T00:00:00') : new Date();
        if (isNaN(d.getTime())) d = new Date();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const yyyy = d.getFullYear();
        // One running serial across ALL varieties, restarting on the month chosen in Seed Lots (default April): continue from the highest number used in that year \u2014
        // counting lots would repeat a number if an earlier lot were deleted.
        const fy = 1;   // a lot being created now is always in the newest series
        let highest = 0;
        seedLots.forEach(l => {
            if (lotFyStart(l) !== fy) return;
            const m = String(l.lotNo || '').match(/\/(\d+)\s*$/);
            if (m) highest = Math.max(highest, parseInt(m[1], 10));
        });
        // Never hand out a number that already exists (possible right after a reset).
        let n = highest + 1, no;
        do { no = `SDS/${code}/${mm}-${yyyy}/${String(n).padStart(3, '0')}`; n++; }
        while (seedLots.some(l => String(l.lotNo).toLowerCase() === no.toLowerCase()));
        return no;
    }

    // Fills the lot-number box as the variety/date are typed, unless the
    // person has edited it by hand \u2014 then their value is left alone.
    let slLotNoManual = false;
    function onSlLotNoInput() { slLotNoManual = true; updateLotPreview(); }

    function autoFillLotNo() {
        const variety = document.getElementById('slVariety').value;
        const date = document.getElementById('slDate').value;
        const box = document.getElementById('slLotNo');
        if (!slLotNoManual && box && variety) box.value = nextLotNumberFor(variety, date);
        updateLotPreview();
    }

    // Shows exactly what will be printed on the bag, and says so when a
    // raw-material word has been dropped — otherwise the difference between
    // what was typed and what prints would be invisible until the bags are
    // already labelled.
    function updateLotPreview() {
        const wrap = document.getElementById('slLotPreview');
        const box = document.getElementById('slLotNo');
        if (!wrap || !box) return;
        const val = box.value.trim();
        if (!val) { wrap.style.display = 'none'; return; }
        document.getElementById('slLotPreviewText').innerText = val;
        const variety = document.getElementById('slVariety').value.trim();
        const code = varietyCode(variety);
        const typedCode = String(variety).toUpperCase()
            .replace(/[^A-Z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
        const note = document.getElementById('slLotPreviewNote');
        note.innerText = (code && typedCode && code !== typedCode)
            ? `"${variety}" shortened to "${code}" \u2014 a finished seed bag shouldn't carry raw-material wording.`
            : '';
        wrap.style.display = 'block';
    }

    // Splitting a full lot: carries over variety, crop category and class,
    // and pre-fills the next number in that variety's sequence, so only the
    // purchase has to be re-pointed at the new lot.
    let splitFarmerId = '';
    function splitLot(fromLotId) {
        const src = lotById(fromLotId);
        if (!src) return;
        openPanel('panelSeedLots');
        cancelSeedLotEdit();
        slLotNoManual = false;
        document.getElementById('slVariety').value = src.variety;
        document.getElementById('slCropCat').value = src.cropCat || 'LARGE';
        document.getElementById('slCustomMax').value = src.customMaxKg || '';
        document.getElementById('slClass').value = src.seedClass || 'Truthfully Labelled';
        document.getElementById('slProducer').value = src.producer || '';
        splitFarmerId = lotFarmerId(src);
        onSlCropCatChange();
        document.getElementById('slDate').value = todayKey();
        autoFillLotNo();
        window.scrollTo({ top: 0, behavior: 'smooth' });
        alert(`New lot ready for ${src.variety}, continuing from ${src.lotNo}.\n\n`
            + `Check the details and press Save Lot, then point the next purchase at it.`);
    }

    function onSlCropCatChange() {
        const v = document.getElementById('slCropCat').value;
        document.getElementById('slCustomMaxWrap').style.display = (v === 'CUSTOM') ? '' : 'none';
    }

    // Shown live under the lot picker on Raw Purchase, so the person sees
    // the lot filling up while entering rather than after saving.
    // Lot automation for a raw purchase. The purchase joins the newest lot of
    // the same variety that is still collecting raw seed (not yet dried or
    // processed) and has room under its size cap; if there is none, a new lot
    // is opened with the next number. Returns what WOULD happen, so the form
    // can preview it, and the post handler can then do it.
    function planRpLot() {
        const item = stockItems.find(s => s.id == document.getElementById('rpItem').value);
        if (!item) return null;
        return planLot(item.name, rpQuintals(), document.getElementById('rpDate').value, document.getElementById('rpParty').value);
    }

    // The farmer a lot belongs to: stored on the lot, or for older lots the
    // vendor of the first raw purchase in it.
    function lotFarmerId(l) {
        if (l.farmerId) return String(l.farmerId);
        const t = transactions.find(x => x.rawPurchase && x.lotId == l.id);
        return t && t.partyId ? String(t.partyId) : '';
    }

    // One lot = one variety from one farmer, so the same variety bought from
    // different farmers gets different lot numbers.
    function planLot(name, qtl, date, farmerId, forceNew) {
        const item = { name };
        const code = varietyCode(item.name);
        const open = seedLots
            .filter(l => varietyCode(l.variety) === code && String(farmerId || '') === lotFarmerId(l) && ['Open', 'Raw In'].includes(lotStatus(l.id)))
            .sort((x, y) => lotSeq(y) - lotSeq(x));
        const room = open.find(l => {
            const c = lotCapacity(l.id);
            return c.maxQtl == null || c.used + qtl <= c.maxQtl + 0.0001;
        });
        if (room && !forceNew) return { lot: room };
        // shortcut: new lots start as Large/Medium (20,000 kg); change the crop category in Seed Lots for small-seeded crops.
        const maxQtl = LOT_MAX_KG.LARGE / 100;
        if (qtl > maxQtl) return { error: `This purchase (${qtl} qtl) is more than the maximum lot size of ${maxQtl} qtl. Enter it as two or more purchases so each fits in a lot.` };
        return { newLotNo: nextLotNumberFor(item.name, date), variety: item.name, date, farmerId: farmerId ? String(farmerId) : '',
                 fullLot: open[0] && !room ? open[0] : null };
    }

    // Gives a lot to raw purchases entered before lots were automatic, oldest
    // first, using the same rules as a new purchase.
    // Old purchases may lack rawQtl (entered before it existed): work it out
    // from the entered line. Bags need a weight, taken from the item master
    // (packKg or "50 kg" in the name); 0 means unknown.
    function oldPurchaseQtl(t) {
        if (Number(t.rawQtl) > 0) return Number(t.rawQtl);
        const l = t.items && t.items[0]; if (!l) return 0;
        const u = String(t.rawUnitEntered || l.uom || '').toLowerCase();
        const qty = Number(l.qty) || 0;
        if (/^(quintal|qtl|qtls|quintals)$/.test(u)) return qty;
        if (/^(kg|kgs)$/.test(u)) return qty / 100;
        const it = stockItems.find(s => s.id == l.itemId);
        const kg = it && (it.packKg > 0 ? it.packKg : ((/(\d+(?:\.\d+)?)\s*kgs?\b/i.exec(it.name || '') || [])[1] || 0));
        return kg ? qty * Number(kg) / 100 : 0;
    }

    async function assignLotsToOldPurchases() {
        const todo = transactions.filter(t => (t.rawPurchase || t.type === 'RawPurchase') && !t.lotId)
            .sort((x, y) => String(x.date).localeCompare(String(y.date)) || x.id - y.id);
        if (!todo.length) return alert('Every raw purchase already has a lot.');
        if (!(await confirmAsync(`${todo.length} raw purchase${todo.length === 1 ? ' has' : 's have'} no lot. Assign them to lots automatically, oldest first?`, { okText: 'Assign lots' }))) return;
        let done = 0, noQty = [], skipped = [];
        todo.forEach(t => {
            const name = (t.items && t.items[0] && t.items[0].name) || '';
            const qtl = oldPurchaseQtl(t);
            const plan = name ? planLot(name, qtl, t.date, t.partyId) : null;
            if (!plan || plan.error) { skipped.push(t.invNo); return; }
            const id = applyRpLotPlan(plan);
            t.rawPurchase = true;
            if (qtl > 0) t.rawQtl = qtl; else noQty.push(t.invNo);
            t.lotId = id; t.lotNo = lotById(id).lotNo; done++;
        });
        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        syncCloud(); render(); renderSeedLots();
        alert(`${done} purchase${done === 1 ? '' : 's'} assigned to lots.` +
            (noQty.length ? `\n\nWeight in quintals could not be worked out for: ${noQty.join(', ')} (bag weight unknown). They have a lot number but count 0 quintals.` : '') +
            (skipped.length ? `\n\nSkipped (larger than one lot): ${skipped.join(', ')}.` : ''));
    }

    // Carries out planRpLot(): creates the lot if needed and returns its id.
    function applyRpLotPlan(plan) {
        if (plan.lot) return plan.lot.id;
        const lot = {
            id: newId(seedLots), lotNo: plan.newLotNo, variety: plan.variety,
            cropCat: 'LARGE', customMaxKg: null, seedClass: 'Truthfully Labelled',
            date: plan.date, farmerId: plan.farmerId || '',
            producer: ((parties.find(p => p.id == plan.farmerId) || {}).name) || ''
        };
        seedLots.push(lot);
        localStorage.setItem('tally_mob_seedlots', JSON.stringify(seedLots));
        syncCloud();
        populateLotDropdowns();
        return lot.id;
    }

    function updateRpLotCapacity() {
        const el = document.getElementById('rpLotCapacity');
        if (!el) return;
        const sel = document.getElementById('rpLot');
        if (sel && sel.value === 'AUTO') {
            const plan = planRpLot();
            if (!plan) { el.innerText = ''; return; }
            el.innerHTML = plan.error ? `<span style="color:var(--danger); font-weight:600;">${escapeHtml(plan.error)}</span>`
                : plan.lot ? `<span style="color:var(--text-muted);">This farmer's lot <b>${escapeHtml(plan.lot.lotNo)}</b> has space (${lotCapacity(plan.lot.id).remaining == null ? '' : (lotCapacity(plan.lot.id).remaining * 100).toLocaleString('en-IN', { maximumFractionDigits: 0 }) + ' kg left'}). You will be asked: add to it or open a new lot.</span>`
                : `<span style="color:var(--text-muted);">${plan.fullLot ? `Lot <b>${escapeHtml(plan.fullLot.lotNo)}</b> has no room for this much, so a` : 'A'} new lot <b>${escapeHtml(plan.newLotNo)}</b> will be opened for this farmer.</span>`;
            return;
        }
        if (!sel || !sel.value) { el.innerText = ''; return; }
        const cap = lotCapacity(sel.value);
        if (cap.maxQtl == null) { el.innerText = ''; return; }
        const adding = rpQuintals();
        const after = cap.used + adding;
        const afterPct = (after / cap.maxQtl) * 100;
        const kg = q => (q * 100).toLocaleString('en-IN', { maximumFractionDigits: 0 });
        if (afterPct > 100) {
            el.innerHTML = `<span style="color:var(--danger); font-weight:600;">Over lot limit:</span> `
                + `${kg(after)} kg of ${kg(cap.maxQtl)} kg max. `
                + `Only ${kg(Math.max(0, cap.remaining))} kg can still go in this lot \u2014 split the rest into a new lot.`;
        } else if (afterPct >= 90) {
            el.innerHTML = `<span style="color:var(--warning); font-weight:600;">Nearly full:</span> `
                + `${kg(after)} kg of ${kg(cap.maxQtl)} kg max (${afterPct.toFixed(0)}%).`;
        } else {
            el.innerHTML = `<span style="color:var(--text-muted);">Lot holds ${kg(cap.used)} kg`
                + `${adding > 0 ? ` \u2192 ${kg(after)} kg` : ''} of ${kg(cap.maxQtl)} kg max.</span>`;
        }
    }



    // Raw seed booked into a lot, from the grower purchases assigned to it.
    // Always in quintals: purchases may be entered in Kg or Bags, so they're
    // normalised here rather than trusting whatever unit was typed.
    function lotRawQty(lotId) {
        return transactions
            .filter(t => t.rawPurchase && t.lotId == lotId)
            .reduce((s, t) => s + (Number(t.rawQtl) || 0), 0);
    }

    function lotDriedOut(lotId) {
        return transactions
            .filter(t => t.type === 'Drying' && t.lotId == lotId)
            .reduce((s, t) => s + (Number(t.qtyOut) || 0), 0);
    }

    function lotDryingLoss(lotId) {
        return transactions
            .filter(t => t.type === 'Drying' && t.lotId == lotId)
            .reduce((s, t) => s + ((Number(t.qtyIn) || 0) - (Number(t.qtyOut) || 0)), 0);
    }

    function populateLotDropdowns() {
        const opts = [...seedLots]
            .sort((a, b) => String(b.lotNo).localeCompare(String(a.lotNo)))
            .map(l => `<option value="${l.id}">${escapeHtml(l.lotNo)} \u2014 ${escapeHtml(l.variety)}${l.producer ? ' \u2014 ' + escapeHtml(l.producer) : ''}</option>`)
            .join('');
        const rp = document.getElementById('rpLot');
        if (rp) {
            const keep = rp.value;
            rp.innerHTML = '<option value="AUTO">Automatic (recommended)</option><option value="">-- No lot --</option>' + opts;
            rp.value = keep || 'AUTO';
        }
        const dry = document.getElementById('dryLot');
        if (dry) {
            const keep = dry.value;
            dry.innerHTML = '<option value="">-- Select Lot --</option>' + opts;
            if (keep) dry.value = keep;
        }
        const cv = document.getElementById('cvLot');
        if (cv) {
            const keep = cv.value;
            cv.innerHTML = '<option value="">-- No lot --</option>' + opts;
            if (keep) cv.value = keep;
        }
    }

    function openNewLotPrompt() {
        openPanel('panelSeedLots');
    }

    function saveSeedLot(e) {
        e.preventDefault();
        if (!isAdmin() && !hasPermission('seedProcessEdit')) {
            alert("Only an admin, or a user with 'Create / edit Seed Processing entries' turned on, can save a lot.");
            return false;
        }
        const lotNo = document.getElementById('slLotNo').value.trim();
        const variety = document.getElementById('slVariety').value.trim();
        if (!lotNo || !variety) return false;
        // Lot numbers are assigned by the plant, so the app enforces
        // uniqueness — two lots sharing a number would make the register
        // ambiguous exactly where it matters most.
        const clash = seedLots.find(l => l.lotNo.toLowerCase() === lotNo.toLowerCase() && l.id != editingSeedLotId);
        if (clash) { alert(`Lot "${lotNo}" already exists. Lot numbers must be unique.`); return false; }

        const payload = {
            lotNo: lotNo,
            variety: variety,
            cropCat: document.getElementById('slCropCat').value,
            customMaxKg: (() => {
                const v = parseFloat(document.getElementById('slCustomMax').value);
                return isFinite(v) && v > 0 ? v : null;
            })(),
            seedClass: document.getElementById('slClass').value,
            date: document.getElementById('slDate').value,
            producer: document.getElementById('slProducer').value.trim()
        };
        // Growers typed by name are matched to a party so the lot is tied to that farmer.
        const pm = payload.producer && parties.find(p => String(p.name).trim().toLowerCase() === payload.producer.toLowerCase());
        if (editingSeedLotId) {
            const lot = lotById(editingSeedLotId);
            const oldNo = lot.lotNo;
            Object.assign(lot, payload);
            if (pm) lot.farmerId = String(pm.id);
            // Purchases, drying and processing entries keep a copy of the lot
            // number, so a renamed lot must be renamed there too.
            if (oldNo !== lot.lotNo) {
                transactions.forEach(t => {
                    if (t.lotId != lot.id) return;
                    t.lotNo = lot.lotNo;
                    if (t.processedLotNo && t.processedLotNo.startsWith(oldNo + '-P')) t.processedLotNo = lot.lotNo + t.processedLotNo.slice(oldNo.length);
                });
                localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
            }
        } else {
            seedLots.push(Object.assign({ id: newId(seedLots) }, payload, pm ? { farmerId: String(pm.id) } : (splitFarmerId ? { farmerId: splitFarmerId } : {})));
        }
        localStorage.setItem('tally_mob_seedlots', JSON.stringify(seedLots));
        syncCloud();
        cancelSeedLotEdit();
        renderSeedLots();
        populateLotDropdowns();
        return false;
    }

    // One-time tidy-up: renumber every existing lot as 001, 002... per financial
    // year (oldest first), keeping the variety and month-year part of its number.
    // Purchases, drying and processing entries are renamed along with it.
    async function renumberLotsByFY() {
        if (!isAdmin()) return alert('Only an admin can renumber lots.');
        const sorted = seedLots.slice().sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')) || a.id - b.id);
        const counters = {}, plan = [];
        for (const l of sorted) {
            const fy = lotFyStart(l);
            if (fy === null) continue;
            counters[fy] = (counters[fy] || 0) + 1;
            const seq = String(counters[fy]).padStart(3, '0');
            const base = /\/\d+\s*$/.test(l.lotNo) ? l.lotNo.replace(/\d+\s*$/, '') : l.lotNo + '/';
            const next = base + seq;
            if (next !== l.lotNo) plan.push({ l, next });
        }
        if (!plan.length) return alert('Lot numbers are already in order.');
        const list = plan.slice(0, 12).map(p => `${p.l.lotNo}  \u2192  ${p.next}`).join('\n') + (plan.length > 12 ? `\n...and ${plan.length - 12} more` : '');
        if (!(await confirmAsync(`Renumber ${plan.length} lot(s)?\n\n${list}\n\nIf bags or labels are already printed with the old numbers, they will no longer match. This cannot be undone.`))) return;
        const taken = new Set(seedLots.map(l => l.lotNo.toLowerCase()));
        // Two-pass so a lot taking another lot's old number can never clash midway.
        const olds = plan.map(p => p.l.lotNo);
        plan.forEach((p, i) => {
            transactions.forEach(t => {
                if (t.lotId != p.l.id) return;
                t.lotNo = p.next;
                if (t.processedLotNo && t.processedLotNo.startsWith(olds[i] + '-P')) t.processedLotNo = p.next + t.processedLotNo.slice(olds[i].length);
            });
            p.l.lotNo = p.next;
        });
        if (new Set(seedLots.map(l => l.lotNo.toLowerCase())).size !== seedLots.length) {
            alert('Renumbering would create a duplicate lot number, so nothing was changed. Please reload the app.');
            return;
        }
        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        localStorage.setItem('tally_mob_seedlots', JSON.stringify(seedLots));
        syncCloud();
        renderSeedLots();
        populateLotDropdowns();
        alert(`${plan.length} lot(s) renumbered.`);
    }

    function editSeedLot(id) {
        const l = lotById(id);
        if (!l) return;
        editingSeedLotId = id;
        document.getElementById('slLotNo').value = l.lotNo;
        document.getElementById('slVariety').value = l.variety;
        document.getElementById('slCropCat').value = l.cropCat || 'LARGE';
        document.getElementById('slCustomMax').value = l.customMaxKg || '';
        onSlCropCatChange();
        document.getElementById('slClass').value = l.seedClass || 'Truthfully Labelled';
        document.getElementById('slDate').value = l.date || '';
        document.getElementById('slProducer').value = l.producer || '';
        document.getElementById('slSubmitBtn').innerText = 'Update Lot';
        document.getElementById('slCancelBtn').style.display = '';
        window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    function cancelSeedLotEdit() {
        editingSeedLotId = null;
        splitFarmerId = '';
        slLotNoManual = false;
        document.getElementById('seedLotForm').reset();
        document.getElementById('slDate').value = todayKey();
        document.getElementById('slSubmitBtn').innerText = 'Save Lot';
        document.getElementById('slCancelBtn').style.display = 'none';
    }

    async function deleteSeedLot(id) {
        if (!isAdmin() && !hasPermission('seedProcessDelete')) {
            return alert("Only an admin, or a user with 'Delete Seed Processing entries' turned on, can delete a lot.");
        }
        const l = lotById(id);
        if (!l) return;
        // Deleting a lot that purchases or drying entries point at would
        // orphan them and break the register, so it's blocked rather than
        // silently cascading.
        const used = transactions.some(t => t.lotId == id);
        if (used) return alert(`Cannot delete lot "${l.lotNo}" \u2014 purchases or processing entries are linked to it. Remove those first.`);
        if (!(await confirmAsync(`Delete lot "${l.lotNo}"? This cannot be undone.`))) return;
        seedLots = seedLots.filter(x => x.id != id);
        localStorage.setItem('tally_mob_seedlots', JSON.stringify(seedLots));
        syncCloud();
        renderSeedLots();
        populateLotDropdowns();
    }

    // A lot's stage, derived from what's actually been recorded rather than
    // stored as a field that could drift out of step with the vouchers.
    function lotStatus(lotId) {
        const raw = lotRawQty(lotId);
        if (raw <= 0) return 'Open';
        const dried = transactions.some(t => t.type === 'Drying' && t.lotId == lotId);
        const processed = transactions.some(t => t.conversion && t.lotId == lotId);
        if (processed) return 'Processed';
        if (dried) return 'Dried';
        return 'Raw In';
    }

    // Financial year (Apr-Mar) of a lot, as its starting year, from its date or its number.
    function lotFinYear(l) {
        let m = String(l.date || '').match(/^(\d{4})-(\d{2})/), y, mo;
        if (m) { y = +m[1]; mo = +m[2]; }
        else { m = String(l.lotNo || '').match(/\/(\d{2})-(\d{4})\//); if (!m) return null; mo = +m[1]; y = +m[2]; }
        return mo >= 4 ? y : y - 1;
    }

    function renderSeedLots() {
        const body = document.getElementById('seedLotsBody');
        if (!body) return;
        // "Show" filter: all lots, one financial year, or before/after the last reset.
        const sel = document.getElementById('lotYearFilter');
        if (sel) {
            const keep = sel.value || 'all';
            const years = [...new Set(seedLots.map(lotFinYear).filter(y => y !== null))].sort((a, b) => b - a);
            sel.innerHTML = '<option value="all">All lots</option>'
                + years.map(y => `<option value="fy${y}">${fyLabel(y)}</option>`).join('')
                + (lotResetAt ? '<option value="new">Since last reset</option><option value="old">Before last reset</option>' : '');
            sel.value = [...sel.options].some(o => o.value === keep) ? keep : 'all';
        }
        const f = sel ? sel.value : 'all';
        const shown = seedLots.filter(l => f === 'all' ? true
            : f === 'new' ? lotFyStart(l) === 1 : f === 'old' ? lotFyStart(l) === 0
            : lotFinYear(l) === Number(f.slice(2)));
        if (seedLots.length === 0 || shown.length === 0) {
            body.innerHTML = `<tr><td colspan="7" style="text-align:center; color:var(--text-muted);">${seedLots.length ? 'No lots in this selection.' : 'No lots yet. Create one above.'}</td></tr>`;
            return;
        }
        body.innerHTML = [...shown]
            .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || b.id - a.id)
            .map(l => {
                const st = lotStatus(l.id);
                return `<tr>
                    <td><strong>${escapeHtml(l.lotNo)}</strong></td>
                    <td>${escapeHtml(l.variety)}${l.producer ? `<div style="font-size:0.7rem; color:var(--text-muted);">${escapeHtml(l.producer)}</div>` : ''}</td>
                    <td>${escapeHtml(l.seedClass || '')}</td>
                    <td><span class="ledger-type-badge">${st}</span></td>
                    <td style="font-family:'JetBrains Mono',monospace;">${lotRawQty(l.id).toFixed(2)} Qtl</td>
                    <td>${(() => {
                        const cap = lotCapacity(l.id);
                        if (cap.maxQtl == null) return '<span style="color:var(--text-muted);">\u2014</span>';
                        const colour = cap.state === 'over' ? 'var(--danger)'
                                     : cap.state === 'near' ? 'var(--warning)' : 'var(--success)';
                        const kg = q => (q * 100).toLocaleString('en-IN', { maximumFractionDigits: 0 });
                        return `<div style="font-size:0.72rem; font-family:'JetBrains Mono',monospace; color:${colour}; font-weight:600;">`
                             + `${kg(cap.used)} / ${kg(cap.maxQtl)} kg</div>`
                             + `<div style="height:4px; background:var(--bg-hover); border-radius:2px; margin-top:3px; overflow:hidden;">`
                             + `<div style="height:100%; width:${Math.min(100, cap.pct).toFixed(0)}%; background:${colour};"></div></div>`
                             + (cap.state === 'over' ? '<div style="font-size:0.64rem; color:var(--danger); margin-top:2px;">Over limit \u2014 split into a new lot</div>' : '');
                    })()}</td>
                    <td style="display:flex; gap:6px;">
                        <button onclick="splitLot(${l.id})" style="padding:4px 10px; font-size:0.75rem; width:auto;" title="Start the next lot for this variety">Split</button>
                        <button onclick="editSeedLot(${l.id})" style="padding:4px 10px; font-size:0.75rem; width:auto;">Edit</button>
                        <button onclick="deleteSeedLot(${l.id})" class="btn-danger" style="padding:4px 10px; font-size:0.75rem;">Delete</button>
                    </td>
                </tr>`;
            }).join('');
    }

    // ---- Drying ----
    function onDryLotChange() {
        const lotId = document.getElementById('dryLot').value;
        if (!lotId) return;
        // Default Qty In to what's still undried in this lot, so the common
        // case (dry the whole lot at once) needs no typing.
        const remaining = lotRawQty(lotId) - transactions
            .filter(t => t.type === 'Drying' && t.lotId == lotId)
            .reduce((s, t) => s + (Number(t.qtyIn) || 0), 0);
        const qtyIn = document.getElementById('dryQtyIn');
        if (qtyIn && !qtyIn.value) qtyIn.value = Math.max(0, remaining).toFixed(2);
        updateDryingLoss();
    }

    // Weight after drying, estimated from moisture. Drying removes water,
    // not seed, so the dry matter is unchanged:
    //     W_in x (100 - M_in) = W_out x (100 - M_out)
    // Returns null when it can't be worked out, rather than a misleading 0.
    function estimateDriedWeight(qtyIn, moistIn, moistOut) {
        if (!(qtyIn > 0)) return null;
        if (moistIn == null || moistOut == null) return null;
        if (!(moistIn >= 0 && moistIn < 100) || !(moistOut >= 0 && moistOut < 100)) return null;
        if (moistOut > moistIn) return null;   // that's wetting, not drying
        return qtyIn * (100 - moistIn) / (100 - moistOut);
    }

    // Marks the Quantity Out field as manually entered, so a later moisture
    // tweak doesn't silently overwrite a real weighing.
    let dryQtyOutManual = false;
    function onDryQtyOutInput() {
        dryQtyOutManual = !!document.getElementById('dryQtyOut').value;
        updateDryingLoss();
    }

    function updateDryingLoss() {
        const inQ = parseFloat(document.getElementById('dryQtyIn').value) || 0;
        const outRaw = document.getElementById('dryQtyOut').value;
        const moistIn = parseFloat(document.getElementById('dryMoistIn').value);
        const moistOut = parseFloat(document.getElementById('dryMoistOut').value);
        const est = estimateDriedWeight(inQ, isFinite(moistIn) ? moistIn : null,
                                              isFinite(moistOut) ? moistOut : null);
        const note = document.getElementById('dryEstimateNote');
        const lossEl = document.getElementById('dryLossDisplay');

        let effectiveOut, isEstimate;
        if (outRaw !== '' && parseFloat(outRaw) > 0) {
            effectiveOut = parseFloat(outRaw);
            isEstimate = false;
        } else if (est != null) {
            effectiveOut = est;
            isEstimate = true;
        } else {
            effectiveOut = null;
            isEstimate = false;
        }

        if (note) {
            if (outRaw !== '' && parseFloat(outRaw) > 0) {
                note.innerText = est != null
                    ? `Weighed. (Moisture would suggest about ${est.toFixed(2)} Qtl.)`
                    : 'Weighed.';
                note.style.color = 'var(--text-muted)';
            } else if (est != null) {
                note.innerText = `Not weighed \u2014 estimated ${est.toFixed(2)} Qtl from the moisture readings.`;
                note.style.color = 'var(--warning)';
            } else {
                note.innerText = 'Not weighed. Enter moisture before and after to estimate the weight, or type the weight.';
                note.style.color = 'var(--text-muted)';
            }
        }
        if (lossEl) {
            lossEl.innerText = (effectiveOut == null)
                ? '\u2014'
                : `${Math.max(0, inQ - effectiveOut).toFixed(2)} Qtl${isEstimate ? ' (est.)' : ''}`;
        }
    }

    // Cleaned seed (quintals) + packing size (kg) -> number of packets.
    // Auto-filling the bag count means the two figures can't silently
    // disagree, which they would if both were typed by hand. It only fills
    // the field when empty or previously auto-filled, so a manual override
    // (short-filled last bag, say) is never overwritten.
    let cvBagsAutoFilled = true;
    function updateCvPacking() {
        const cleaned = parseFloat(document.getElementById('cvCleanedQtl').value) || 0;
        const packKg = parseFloat(document.getElementById('cvPackSize').value) || 0;
        const preview = document.getElementById('cvPackPreview');
        const outEl = document.getElementById('cvOutQty');
        if (cleaned <= 0 || packKg <= 0) {
            if (preview) preview.innerText = 'Enter cleaned seed and packing size to work out the number of bags.';
            return;
        }
        const bags = Math.floor((cleaned * 100) / packKg);
        const usedKg = bags * packKg;
        const leftoverKg = (cleaned * 100) - usedKg;
        if (preview) {
            preview.innerText = `${cleaned} Qtl \u00f7 ${packKg} kg = ${bags} bags`
                + (leftoverKg > 0.004 ? ` (${leftoverKg.toFixed(2)} kg left over)` : '');
        }
        if (outEl && (cvBagsAutoFilled || !outEl.value)) {
            outEl.value = bags;
            cvBagsAutoFilled = true;
        }
    }

    function saveDrying(e) {
        e.preventDefault();
        if (!isAdmin() && !hasPermission('seedProcessEdit')) {
            alert("Only an admin, or a user with 'Create / edit Seed Processing entries' turned on, can save a drying entry.");
            return false;
        }
        const lotId = document.getElementById('dryLot').value;
        const qtyIn = parseFloat(document.getElementById('dryQtyIn').value) || 0;
        const outRaw = document.getElementById('dryQtyOut').value;
        const moistInV = parseFloat(document.getElementById('dryMoistIn').value);
        const moistOutV = parseFloat(document.getElementById('dryMoistOut').value);
        const moistIn = isFinite(moistInV) ? moistInV : null;
        const moistOut = isFinite(moistOutV) ? moistOutV : null;

        if (!lotId) { alert('Select a lot.'); return false; }
        if (qtyIn <= 0) { alert('Enter the quantity going in to dry.'); return false; }

        // Weighed figure wins; otherwise fall back to the moisture estimate.
        let qtyOut, outIsEstimate;
        if (outRaw !== '' && parseFloat(outRaw) > 0) {
            qtyOut = parseFloat(outRaw);
            outIsEstimate = false;
            if (qtyOut > qtyIn) { alert('Quantity out cannot be more than quantity in \u2014 drying removes moisture, it cannot add weight.'); return false; }
        } else {
            const est = estimateDriedWeight(qtyIn, moistIn, moistOut);
            if (est == null) {
                alert("This lot wasn't weighed after drying, so the weight can't be worked out.\n\n"
                    + "Either enter the weight, or fill in moisture % before and after and it will be estimated from those.");
                return false;
            }
            qtyOut = est;
            outIsEstimate = true;
        }

        const lot = lotById(lotId);
        transactions.push({
            id: newId(transactions),
            invNo: nextVoucherNo('Drying', 'DRY', null, document.getElementById('dryDateIn').value),
            type: 'Drying',
            drying: true,
            date: document.getElementById('dryDateIn').value,
            dateOut: document.getElementById('dryDateOut').value || '',
            lotId: Number(lotId),
            lotNo: lot ? lot.lotNo : '',
            qtyIn: qtyIn,
            qtyOut: qtyOut,
            // Recorded so the register can show whether this weight was
            // actually measured or worked out from moisture.
            outIsEstimate: outIsEstimate,
            moistIn: moistIn,
            moistOut: moistOut,
            notes: document.getElementById('dryNotes').value.trim(),
            // Shape-compatibility with generic transaction handling.
            partyId: null, partyName: '', items: [], taxable: 0, totalTax: 0, grandTotal: 0
        });
        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        syncCloud();
        document.getElementById('dryingForm').reset();
        document.getElementById('dryDateIn').value = todayKey();
        dryQtyOutManual = false;
        updateDryingLoss();
        renderDrying();
        populateLotDropdowns();
        alert('Drying entry saved.');
        return false;
    }

    async function deleteDrying(txnId) {
        if (!isAdmin() && !hasPermission('seedProcessDelete')) {
            return alert("Only an admin, or a user with 'Delete Seed Processing entries' turned on, can delete a drying entry.");
        }
        const t = transactions.find(x => x.id == txnId);
        if (!t) return;
        if (!(await confirmAsync(`Delete drying entry ${t.invNo} for lot ${t.lotNo}?`))) return;
        transactions = transactions.filter(x => x.id != txnId);
        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        syncCloud();
        renderDrying();
    }

    function renderDrying() {
        const body = document.getElementById('dryingBody');
        if (!body) return;
        const rows = transactions.filter(t => t.type === 'Drying')
            .sort((a, b) => String(b.date).localeCompare(String(a.date)) || b.id - a.id);
        if (rows.length === 0) {
            body.innerHTML = '<tr><td colspan="7" style="text-align:center; color:var(--text-muted);">No drying entries yet.</td></tr>';
            return;
        }
        body.innerHTML = rows.map(t => {
            const loss = (Number(t.qtyIn) || 0) - (Number(t.qtyOut) || 0);
            const moist = (t.moistIn != null || t.moistOut != null)
                ? `${t.moistIn != null ? t.moistIn + '%' : '\u2014'} \u2192 ${t.moistOut != null ? t.moistOut + '%' : '\u2014'}`
                : '\u2014';
            return `<tr>
                <td>${escapeHtml(t.date)}</td>
                <td><strong>${escapeHtml(t.lotNo || '')}</strong></td>
                <td style="font-family:'JetBrains Mono',monospace;">${(Number(t.qtyIn)||0).toFixed(2)}</td>
                <td style="font-family:'JetBrains Mono',monospace;">${(Number(t.qtyOut)||0).toFixed(2)}${t.outIsEstimate ? '<span style="font-size:0.62rem; color:var(--warning); margin-left:4px;">est.</span>' : ''}</td>
                <td style="font-family:'JetBrains Mono',monospace; color:var(--warning);">${loss.toFixed(2)}</td>
                <td style="font-size:0.78rem;">${moist}</td>
                <td><button onclick="deleteDrying(${t.id})" class="btn-danger" style="padding:4px 10px; font-size:0.75rem;">Delete</button></td>
            </tr>`;
        }).join('');
    }

    function onPrPeriodChange() {
        document.getElementById('prCustomWrap').style.display =
            (document.getElementById('prPeriod').value === 'custom') ? 'block' : 'none';
        renderProcessingRegister();
    }

    // Cleaned seed produced for a lot, from Processing (conversion) entries.
    function lotCleanedQtl(lotId) {
        return transactions
            .filter(t => t.conversion && t.lotId == lotId)
            .reduce((s, t) => s + (Number(t.cleanedQtl) || 0), 0);
    }

    function renderProcessingRegister() {
        const body = document.getElementById('prBody');
        if (!body) return;

        // Lot filter dropdown, kept in sync with the lots that exist.
        const lotSel = document.getElementById('prLot');
        if (lotSel) {
            const keep = lotSel.value;
            lotSel.innerHTML = '<option value="">All Lots</option>' + [...seedLots]
                .sort((a, b) => String(b.lotNo).localeCompare(String(a.lotNo)))
                .map(l => `<option value="${l.id}">${escapeHtml(l.lotNo)}</option>`).join('');
            if (keep) lotSel.value = keep;
        }

        const range = periodRange(document.getElementById('prPeriod').value,
            document.getElementById('prFrom').value, document.getElementById('prTo').value);
        const lotFilter = lotSel ? lotSel.value : '';
        const lbl = document.getElementById('prPeriodLabel');
        if (lbl) lbl.innerText = document.getElementById('prPeriod').selectedOptions[0].text;

        // One row per GROWER PURCHASE, sharing the lot number — matching the
        // proforma, which has a single grower per row.
        let rows = transactions.filter(t => t.rawPurchase && inRange(t.date, range));
        if (lotFilter) rows = rows.filter(t => t.lotId == lotFilter);
        rows.sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.id - b.id);

        if (rows.length === 0) {
            body.innerHTML = '<tr><td colspan="14" style="text-align:center; color:var(--text-muted);">No raw seed purchases in this period.</td></tr>';
            document.getElementById('prFoot').innerHTML = '';
            renderPaginationControls('processingRegister', 0, renderProcessingRegister);
            return;
        }

        const pageRows = paginateRows('processingRegister', rows);
        let tRaw = 0, tDry = 0, tClean = 0, tProc = 0, tBags = 0;

        body.innerHTML = pageRows.map((t, idx) => {
            const lot = t.lotId ? lotById(t.lotId) : null;
            const party = parties.find(p => p.id == t.partyId);
            const addr = (party && party.address) ? party.address : '';
            const raw = Number(t.rawQtl) || 0;

            // Lot-level figures (drying loss, cleaned seed, bags) are shared
            // across the growers in that lot, so each grower's row shows its
            // OWN share, apportioned by how much raw seed it contributed.
            // Without this a 5-grower lot would show the full lot loss on
            // every row and the column would total five times over.
            let share = 0, dryLoss = 0, cleaned = 0, bags = 0, packSize = null;
            if (lot) {
                // Packing size comes from the processing run(s) for this lot.
                const convs = transactions.filter(x => x.conversion && x.lotId == lot.id && x.packSizeKg);
                if (convs.length) packSize = convs[convs.length - 1].packSizeKg;
                const lotRaw = lotRawQty(lot.id);
                share = lotRaw > 0 ? (raw / lotRaw) : 0;
                dryLoss = lotDryingLoss(lot.id) * share;
                cleaned = lotCleanedQtl(lot.id) * share;
                bags = transactions
                    .filter(x => x.conversion && x.lotId == lot.id)
                    .reduce((s, x) => s + (Number(x.outQty) || 0), 0) * share;
            }
            // Processing loss = what went in to process, minus what came out
            // clean. Only meaningful once processing has actually happened.
            const procLoss = cleaned > 0 ? Math.max(0, (raw - dryLoss) - cleaned) : 0;

            tRaw += raw; tDry += dryLoss; tClean += cleaned; tProc += procLoss; tBags += bags;

            const num = (rows.indexOf(t) + 1);
            const f = n => n.toFixed(2);
            return `<tr>
                <td>${num}</td>
                <td>${escapeHtml(t.date)}</td>
                <td><strong>${escapeHtml(t.partyName || '')}</strong>${addr ? `<div style="font-size:0.68rem; color:var(--text-muted);">${escapeHtml(addr)}</div>` : ''}</td>
                <td>${escapeHtml(lot ? lot.variety : ((t.items && t.items[0]) ? t.items[0].name : ''))}</td>
                <td><strong>${escapeHtml(lot ? lot.lotNo : '\u2014')}</strong>${lot ? transactions.filter(x => x.conversion && x.lotId == lot.id && x.processedLotNo).map(x => `<div style="font-size:0.68rem; color:var(--text-muted);">${escapeHtml(x.processedLotNo)}</div>`).join('') : ''}</td>
                <td>${escapeHtml(lot ? (lot.seedClass || '') : '')}</td>
                <td style="font-family:'JetBrains Mono',monospace;">${f(raw)}</td>
                <td style="font-family:'JetBrains Mono',monospace;">${t.moisturePct != null ? t.moisturePct + '%' : '\u2014'}</td>
                <td style="font-family:'JetBrains Mono',monospace; color:var(--warning);">${dryLoss > 0 ? f(dryLoss) : '\u2014'}</td>
                <td style="font-family:'JetBrains Mono',monospace;">${cleaned > 0 ? f(cleaned) : '\u2014'}</td>
                <td style="font-family:'JetBrains Mono',monospace; color:var(--danger);">${procLoss > 0 ? f(procLoss) : '\u2014'}</td>
                <td style="font-family:'JetBrains Mono',monospace;">${f(raw)}</td>
                <td style="font-family:'JetBrains Mono',monospace;">${packSize ? packSize + ' kg' : '\u2014'}</td>
                <td style="font-family:'JetBrains Mono',monospace;">${bags > 0 ? Math.round(bags) : '\u2014'}</td>
            </tr>`;
        }).join('');

        const f = n => n.toFixed(2);
        document.getElementById('prFoot').innerHTML = `<tr style="font-weight:700;">
            <td colspan="6" style="text-align:right;">Totals (all rows in period)</td>
            <td style="font-family:'JetBrains Mono',monospace;">${f(tRaw)}</td>
            <td></td>
            <td style="font-family:'JetBrains Mono',monospace;">${f(tDry)}</td>
            <td style="font-family:'JetBrains Mono',monospace;">${f(tClean)}</td>
            <td style="font-family:'JetBrains Mono',monospace;">${f(tProc)}</td>
            <td style="font-family:'JetBrains Mono',monospace;">${f(tRaw)}</td>
            <td></td>
            <td style="font-family:'JetBrains Mono',monospace;">${Math.round(tBags)}</td>
        </tr>`;

        renderPaginationControls('processingRegister', rows.length, renderProcessingRegister);
    }

    // ---- Recent Transactions (dashboard widget) ----
    // Shows the last few posted vouchers of any type, newest first.
    // Read-only summary — rows do not open or navigate anywhere.
    // Today's date in the same YYYY-MM-DD form vouchers are stored in,
    // built from LOCAL date parts. Using toISOString() here would convert
    // to UTC first and, for anything past ~05:30 IST, report yesterday.
    function todayKey() {
        const d = new Date();
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    function renderRecentTransactions() {
        const listEl = document.getElementById('recentTxnList');
        if (!listEl) return;

        // Today only, rather than "the last 5 whenever they happened".
        // A dashboard is a picture of the day \u2014 showing months-old
        // vouchers (or the 1-Apr cancelled placeholders) crowded out
        // whatever actually happened at the counter this morning.
        const today = todayKey();
        const todaysTxns = transactions.filter(t => t.date === today);

        // Today's sales total, shown as its own widget above the list.
        // Cancelled placeholders are excluded \u2014 they're zero-value, but
        // they'd wrongly inflate the voucher count beside the figure.
        const todaysSales = todaysTxns.filter(t => t.type === 'Sales' && !t.cancelled);
        const salesTotal = todaysSales.reduce((s, t) => s + (Number(t.grandTotal) || 0), 0);
        const salesAmtEl = document.getElementById('todaySalesAmount');
        const salesCountEl = document.getElementById('todaySalesCount');
        if (salesAmtEl) {
            salesAmtEl.innerText = `\u20B9${salesTotal.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        }
        if (salesCountEl) {
            salesCountEl.innerText = todaysSales.length === 0
                ? 'No sales yet today'
                : `${todaysSales.length} sale${todaysSales.length === 1 ? '' : 's'} today`;
        }

        // Cancelled placeholders are excluded here too — they exist only
        // to explain a gap in the numbering, and listing them as if they
        // were activity is misleading on a screen showing today's work.
        const recent = todaysTxns
            .filter(t => !t.cancelled)
            .sort((a, b) => b.id - a.id)
            .slice(0, 5);

        if (recent.length === 0) {
            listEl.innerHTML = '<div class="recent-txn-empty">No transactions today.</div>';
            return;
        }

        listEl.innerHTML = recent.map(t => {
            const who = t.partyName || t.accountName ||
                (t.type === 'Journal' ? ((t.journalDebit && t.journalDebit.name) || 'Journal Entry') : 'Cash Party');
            const dateLabel = t.date ? new Date(t.date + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '';
            return `
                <div class="recent-txn-row">
                    <div class="recent-txn-main">
                        <div class="recent-txn-party">${escapeHtml(who)}</div>
                        <div class="recent-txn-meta">${escapeHtml(t.type)} &middot; ${escapeHtml(t.invNo || '')} &middot; ${dateLabel}</div>
                    </div>
                    <div class="recent-txn-amt">&#8377;${(t.grandTotal || 0).toLocaleString('en-IN', {minimumFractionDigits: 2})}</div>
                </div>
            `;
        }).join('');
    }

    // Opens Sales Statement scoped to today, so the list reconciles with
    // the Today's Sales figure that was tapped. There's no "Today" preset
    // in that dropdown, so the custom range is used with both ends set to
    // today \u2014 which also leaves the dates visible and editable if the
    // person wants to widen the window from there.
    function openTodaysSales() {
        const today = todayKey();
        openPanel('panelSalesStatement');
        const periodSel = document.getElementById('salesPeriod');
        if (periodSel) periodSel.value = 'custom';
        const fromEl = document.getElementById('salesFrom');
        const toEl = document.getElementById('salesTo');
        if (fromEl) fromEl.value = today;
        if (toEl) toEl.value = today;
        const wrap = document.getElementById('salesCustomWrap');
        if (wrap) wrap.style.display = 'block';
        pageStateFor('salesStatement').page = 1;
        renderSalesStatement();
    }

    // ---- Pending to Receive / Pending to Pay (dashboard tile drill-downs) ----
    // Lists every Sales (or Purchase/RawPurchase) invoice that still has
    // money outstanding, using the same invoiceOutstanding() math the
    // dashboard total itself is built from, so the two always agree.
    function renderPendingReceivable() {
        // Group every outstanding Sales invoice by customer, so someone
        // with several unpaid invoices shows as ONE row with a combined
        // balance, not one row per invoice — but each individual invoice
        // number is still listed and clickable right there in that row,
        // opening that invoice directly, so you don't have to leave this
        // screen to see which specific invoices make up the total.
        const byParty = {};
        transactions
            .filter(t => t.type === 'Sales')
            .forEach(t => {
                const due = invoiceOutstanding(t);
                if (due <= 0.001) return;
                if (!byParty[t.partyId]) {
                    byParty[t.partyId] = { partyId: t.partyId, partyName: t.partyName, invoiceCount: 0, totalInvoiced: 0, totalDue: 0, invoices: [] };
                }
                byParty[t.partyId].invoiceCount += 1;
                byParty[t.partyId].totalInvoiced += t.grandTotal;
                byParty[t.partyId].totalDue += due;
                byParty[t.partyId].invoices.push({ id: t.id, invNo: t.invNo });
            });

        const rows = Object.values(byParty).sort((a, b) => b.totalDue - a.totalDue);

        const body = document.getElementById('pendingReceivableBody');
        body.innerHTML = '';
        let total = 0;

        if (rows.length === 0) {
            body.innerHTML = '<tr><td colspan="6" style="text-align:center; color:var(--text-muted);">Nothing pending &mdash; every sale is fully received.</td></tr>';
        } else {
            rows.forEach(r => {
                total += r.totalDue;
                const received = r.totalInvoiced - r.totalDue;
                // Rendered as padded chips rather than underlined text: as plain
                // links, several invoice numbers sat in a tight comma-separated
                // run with no space between them, which is very hard to hit
                // accurately on a phone (and easy to open the wrong one).
                // Only the trailing serial is shown — the "SDS/26-27/INV/"
                // prefix is identical on every row and just consumes width.
                const invoiceLinks = r.invoices.map(inv => {
                    const shortNo = (inv.invNo || '').split('/').pop();
                    return `<span class="inv-chip" onclick="event.stopPropagation(); printInvoice(${inv.id})" title="Open ${escapeHtml(inv.invNo)}">${escapeHtml(shortNo)}</span>`;
                }).join('');
                body.insertAdjacentHTML('beforeend', `
                    <tr style="cursor:pointer;" title="Open party ledger" onclick="openPartyLedgerFromReport(${r.partyId})">
                        <td style="color:var(--accent); text-decoration:underline;">${escapeHtml(r.partyName)}</td>
                        <td class="inv-chip-cell" style="white-space:normal;">${invoiceLinks}</td>
                        <td>\u20B9${money(r.totalInvoiced)}</td>
                        <td style="color:var(--text-muted);">\u20B9${received.toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>
                        <td style="color:var(--success); font-weight:bold;">\u20B9${money(r.totalDue)}</td>
                        <td><button type="button" class="btn-success" style="width:auto; padding:4px 10px; font-size:0.75rem;" onclick="event.stopPropagation(); sendSmsReminder(${r.partyId}, ${r.totalDue})">SMS</button></td>
                    </tr>
                `);
            });
        }

        document.getElementById('prTotalReceivable').innerText = `\u20B9${total.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
        document.getElementById('prCountReceivable').innerText = rows.length;
    }

    function renderPendingPayable() {
        // Same grouping as renderPendingReceivable, mirrored for vendors —
        // one row per vendor with a combined outstanding balance across
        // every unpaid Purchase/RawPurchase voucher, with each individual
        // voucher number listed and clickable in that same row.
        const byParty = {};
        transactions
            .filter(t => t.type === 'Purchase' || t.type === 'RawPurchase')
            .forEach(t => {
                const due = invoiceOutstanding(t);
                if (due <= 0.001) return;
                if (!byParty[t.partyId]) {
                    byParty[t.partyId] = { partyId: t.partyId, partyName: t.partyName, invoiceCount: 0, totalInvoiced: 0, totalDue: 0, invoices: [] };
                }
                byParty[t.partyId].invoiceCount += 1;
                byParty[t.partyId].totalInvoiced += t.grandTotal;
                byParty[t.partyId].totalDue += due;
                byParty[t.partyId].invoices.push({ id: t.id, invNo: t.invNo });
            });

        const rows = Object.values(byParty).sort((a, b) => b.totalDue - a.totalDue);

        const body = document.getElementById('pendingPayableBody');
        body.innerHTML = '';
        let total = 0;

        if (rows.length === 0) {
            body.innerHTML = '<tr><td colspan="6" style="text-align:center; color:var(--text-muted);">Nothing pending &mdash; every purchase is fully paid.</td></tr>';
        } else {
            rows.forEach(r => {
                total += r.totalDue;
                const paid = r.totalInvoiced - r.totalDue;
                const invoiceLinks = r.invoices.map(inv =>
                    `<span class="inv-chip" onclick="event.stopPropagation(); printInvoice(${inv.id})" title="Open ${escapeHtml(inv.invNo)}">${escapeHtml((inv.invNo || '').split('/').pop())}</span>`
                ).join('');
                body.insertAdjacentHTML('beforeend', `
                    <tr style="cursor:pointer;" title="Open vendor ledger" onclick="openPartyLedgerFromReport(${r.partyId})">
                        <td style="color:var(--accent); text-decoration:underline;">${escapeHtml(r.partyName)}</td>
                        <td class="inv-chip-cell" style="white-space:normal;">${invoiceLinks}</td>
                        <td>\u20B9${money(r.totalInvoiced)}</td>
                        <td style="color:var(--text-muted);">\u20B9${paid.toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>
                        <td style="color:var(--danger); font-weight:bold;">\u20B9${money(r.totalDue)}</td>
                    </tr>
                `);
            });
        }

        document.getElementById('prTotalPayable').innerText = `\u20B9${total.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
        document.getElementById('prCountPayable').innerText = rows.length;
    }


    document.getElementById('vDate').valueAsDate = new Date();  

    function escapeHtml(str) {
        return (str || '').replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    }

    // ================================================================
    // MULTI-SELECT + BATCH PRINT (shared by every list screen)
    //
    // Each list keeps its own Set of selected transaction ids, keyed by a
    // listKey string (e.g. 'salesStatement', 'ledgerStatement'). A screen
    // just needs a checkbox per row with data-select-key/data-select-id,
    // a "select all" checkbox, a counter span, and a Print Selected button
    // — all driven by the functions below.
    // ================================================================
    // ================================================================
    // PAGINATION (shared by every list screen)
    //
    // Each list keeps its current page number, keyed by the same listKey
    // string convention as the selection engine. A screen just needs to
    // call paginateRows(listKey, allRows) right before rendering to slice
    // out the current page, then renderPaginationControls(listKey,
    // totalRowCount, rerenderFn) to draw the Prev/Next + page indicator.
    // Default page size is 25 rows; changing the page size resets to page 1.
    // ================================================================
    const listPageState = {}; // { [listKey]: { page: 1, pageSize: 25 } }
    const DEFAULT_PAGE_SIZE = 25;

    // Money formatter that survives bad data. Vouchers can legitimately
    // arrive with a null/undefined/NaN amount \u2014 from a partially-synced
    // record, an older import, or a voucher type that never sets a given
    // field \u2014 and calling .toLocaleString() straight on those throws,
    // which took down the whole report render rather than just showing a
    // blank cell. Anything unusable formats as 0.00 instead of crashing.
    function money(v, opts) {
        const n = Number(v);
        return (isFinite(n) ? n : 0).toLocaleString('en-IN',
            Object.assign({ minimumFractionDigits: 2, maximumFractionDigits: 2 }, opts || {}));
    }

    function pageStateFor(listKey) {
        if (!listPageState[listKey]) listPageState[listKey] = { page: 1, pageSize: DEFAULT_PAGE_SIZE };
        return listPageState[listKey];
    }

    // Slices the full row array down to just the current page. Also
    // clamps the page number back into range if the underlying data
    // shrank (e.g. a filter narrowed the results) so you're never stuck
    // looking at an empty page 4 of 2.
    function paginateRows(listKey, allRows) {
        const state = pageStateFor(listKey);
        const totalPages = Math.max(1, Math.ceil(allRows.length / state.pageSize));
        if (state.page > totalPages) state.page = totalPages;
        if (state.page < 1) state.page = 1;
        const start = (state.page - 1) * state.pageSize;
        return allRows.slice(start, start + state.pageSize);
    }

    function goToPage(listKey, page, rerenderFn) {
        const state = pageStateFor(listKey);
        state.page = page;
        rerenderFn();
        // Scroll the list back into view — jumping pages while scrolled
        // halfway down a long list is disorienting otherwise.
        const anchor = document.querySelector(`[data-page-anchor="${listKey}"]`);
        if (anchor) anchor.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    function changePageSize(listKey, newSize, rerenderFn) {
        const state = pageStateFor(listKey);
        state.pageSize = Number(newSize);
        state.page = 1; // always reset to page 1 — a stale page number would make no sense at a new page size
        rerenderFn();
    }

    // Renders "Showing X–Y of Z" plus Prev/Next/page-jump controls into
    // any container with [data-page-controls="listKey"]. Call this once
    // per render, after the rows themselves are drawn.
    function renderPaginationControls(listKey, totalRowCount, rerenderFn) {
        const container = document.querySelector(`[data-page-controls="${listKey}"]`);
        if (!container) return;
        const state = pageStateFor(listKey);
        const totalPages = Math.max(1, Math.ceil(totalRowCount / state.pageSize));
        if (state.page > totalPages) state.page = totalPages;

        if (totalRowCount === 0) { container.innerHTML = ''; return; }

        const start = (state.page - 1) * state.pageSize + 1;
        const end = Math.min(totalRowCount, state.page * state.pageSize);

        window[`__rerender_${listKey}`] = rerenderFn; // stash so inline onclick can reach it without a closure per row

        container.innerHTML = `
            <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; padding:10px 4px; font-size:0.8rem; color:var(--text-muted);">
                <span>Showing ${start}\u2013${end} of ${totalRowCount}</span>
                <div style="display:flex; align-items:center; gap:6px;">
                    <label style="font-size:0.75rem; margin:0;">Rows</label>
                    <select style="width:auto; padding:4px 6px; font-size:0.78rem;" onchange="changePageSize('${listKey}', this.value, window['__rerender_${listKey}'])">
                        <option value="25" ${state.pageSize == 25 ? 'selected' : ''}>25</option>
                        <option value="50" ${state.pageSize == 50 ? 'selected' : ''}>50</option>
                        <option value="100" ${state.pageSize == 100 ? 'selected' : ''}>100</option>
                    </select>
                    <button type="button" ${state.page <= 1 ? 'disabled' : ''} onclick="goToPage('${listKey}', ${state.page - 1}, window['__rerender_${listKey}'])" style="width:auto; padding:6px 12px; font-size:0.78rem; ${state.page <= 1 ? 'opacity:0.4;' : ''}">&#8592; Prev</button>
                    <span style="font-size:0.78rem;">Page ${state.page} of ${totalPages}</span>
                    <button type="button" ${state.page >= totalPages ? 'disabled' : ''} onclick="goToPage('${listKey}', ${state.page + 1}, window['__rerender_${listKey}'])" style="width:auto; padding:6px 12px; font-size:0.78rem; ${state.page >= totalPages ? 'opacity:0.4;' : ''}">Next &#8594;</button>
                </div>
            </div>
        `;
    }

    const listSelections = {};
    const listSelectModeActive = {};

    // Whether a list's checkboxes are currently visible at all. Off by
    // default for every list — checkboxes only appear once "Select" is
    // tapped, and tapping it again (or "Cancel") hides them and clears
    // whatever was ticked, so a hidden selection can never linger unseen.
    function isSelectModeActive(listKey) {
        return !!listSelectModeActive[listKey];
    }

    function toggleSelectMode(listKey) {
        const turningOn = !isSelectModeActive(listKey);
        listSelectModeActive[listKey] = turningOn;
        if (!turningOn) {
            // Leaving select mode always drops any selection — both the
            // internal tracking AND the actual checkbox elements, so
            // re-entering select mode later starts from a clean slate
            // instead of showing stale ticks from before.
            selectionSetFor(listKey).clear();
            document.querySelectorAll(`input[data-select-key="${listKey}"]`).forEach(cb => { cb.checked = false; });
            const selectAllBox = document.querySelector(`input[data-select-all="${listKey}"]`);
            if (selectAllBox) selectAllBox.checked = false;
        }
        applySelectModeUI(listKey);
        updateSelectionUI(listKey);
    }

    // Shows/hides every checkbox column cell for this list (both the
    // header's select-all and each row's own checkbox), and updates the
    // "Select" button's own label so it reads "Cancel" while active.
    function applySelectModeUI(listKey) {
        const active = isSelectModeActive(listKey);
        document.querySelectorAll(`[data-select-col="${listKey}"]`).forEach(el => {
            el.style.display = active ? '' : 'none';
        });
        document.querySelectorAll(`[data-select-togglebtn="${listKey}"]`).forEach(btn => {
            btn.textContent = active ? 'Cancel' : 'Select';
            btn.classList.toggle('select-mode-on', active);
        });
        // Hide the Print Selected button and counter too while not selecting
        // — nothing to print if you can't even tick a box right now.
        document.querySelectorAll(`[data-select-printbtn="${listKey}"]`).forEach(btn => {
            btn.style.display = active ? '' : 'none';
        });
        document.querySelectorAll(`[data-select-count="${listKey}"]`).forEach(el => {
            el.style.display = active ? '' : 'none';
        });
    }

    function selectionSetFor(listKey) {
        if (!listSelections[listKey]) listSelections[listKey] = new Set();
        return listSelections[listKey];
    }

    function toggleRowSelection(listKey, txnId, checked) {
        const set = selectionSetFor(listKey);
        if (checked) set.add(txnId); else set.delete(txnId);
        updateSelectionUI(listKey);
    }

    // Selects/deselects every currently-rendered checkbox for a list at
    // once. Only affects rows actually in the DOM right now (i.e. whatever
    // the current filter/period shows) — not any selection from a
    // different filter state, which avoids silently printing something
    // that's no longer even visible.
    function toggleSelectAll(listKey, checked) {
        const set = selectionSetFor(listKey);
        document.querySelectorAll(`input[data-select-key="${listKey}"]`).forEach(cb => {
            cb.checked = checked;
            const id = Number(cb.dataset.selectId);
            if (checked) set.add(id); else set.delete(id);
        });
        updateSelectionUI(listKey);
    }

    // Clears a list's selection entirely — called whenever the list itself
    // re-renders with a different filter/period, so stale ticks from a
    // previous view never silently carry over into a new one. Also
    // re-applies the current select-mode visibility, since freshly
    // rendered rows' checkbox cells start visible by default and need to
    // be hidden again if the list isn't actively in select mode.
    function clearSelection(listKey) {
        selectionSetFor(listKey).clear();
        applySelectModeUI(listKey);
        updateSelectionUI(listKey);
    }

    function updateSelectionUI(listKey) {
        const set = selectionSetFor(listKey);
        document.querySelectorAll(`[data-select-count="${listKey}"]`).forEach(el => {
            el.textContent = set.size > 0 ? `${set.size} selected` : '';
        });
        document.querySelectorAll(`[data-select-printbtn="${listKey}"]`).forEach(btn => {
            btn.disabled = set.size === 0;
            btn.style.opacity = set.size === 0 ? '0.5' : '1';
        });
        // Keep "select all" reflecting reality: fully checked only if every
        // rendered row is selected, unchecked otherwise (including partial).
        const allBoxes = [...document.querySelectorAll(`input[data-select-key="${listKey}"]`)];
        const selectAllBox = document.querySelector(`input[data-select-all="${listKey}"]`);
        if (selectAllBox) {
            selectAllBox.checked = allBoxes.length > 0 && allBoxes.every(cb => set.has(Number(cb.dataset.selectId)));
        }
    }

    // Prints every selected transaction as a full invoice page, one after
    // another — same layout each would get individually via printInvoice,
    // just composed back-to-back into one print job instead of one at a
    // time. Order follows whatever order the ids were given in (normally
    // the list's current sort order).
    function printSelected(listKey, orderedIdsInCurrentView) {
        if (!canPrintHere()) return;
        const set = selectionSetFor(listKey);
        if (set.size === 0) return;
        const ids = (orderedIdsInCurrentView || []).filter(id => set.has(id));
        // Fall back to Set order if no explicit ordering was given (still
        // correct, just not guaranteed to match the visible row order).
        const finalIds = ids.length ? ids : [...set];

        const pages = finalIds.map(id => buildInvoiceHtml(id)).filter(Boolean);
        if (pages.length === 0) { alert("Nothing to print — the selected entries may have been deleted."); return; }

        const printWindow = window.open('', '_blank');
        if (!printWindow) { alert("Please allow pop-ups to print multiple invoices."); return; }
        printWindow.document.write(`
            <html><head><title>Selected Vouchers</title>
            <style>
                body { font-family: Arial, sans-serif; margin: 0; }
                .invoice-page { padding: 24px; page-break-after: always; }
                .invoice-page:last-child { page-break-after: auto; }
                table { width: 100%; border-collapse: collapse; margin-top: 10px; }
                @media print { .invoice-page { page-break-after: always; } }
            </style>
            </head><body>
                ${pages.map(html => `<div class="invoice-page">${html}</div>`).join('')}
                <script>window.onload = () => { window.print(); };<\/script>
            </body></html>
        `);
        printWindow.document.close();
    }

    // ================================================================
    // PER-USER GRANULAR PERMISSIONS
    //
    // "Admin" is unchanged — userRoles[email] === 'admin' still means full
    // authority over everything, exactly as before.
    //
    // A "User" (renamed from the old fixed "Staff" role) is no longer one
    // fixed bundle. userRoles[email] for a User is now an OBJECT of
    // individual Yes/No permission flags, not the plain string 'staff'.
    // Older accounts that still have the plain string 'staff' saved from
    // before this change are treated as ALL PERMISSIONS OFF by default —
    // exactly what the old "Staff" role already restricted them to for
    // deletes/opening-balance/FY, so nobody who already existed suddenly
    // gains new abilities just because the data shape changed under them.
    // An admin can open Users at any time and turn on whichever specific
    // permissions that account should actually have.
    // ================================================================
    const PERMISSION_DEFS = [
        { key: 'editVoucher',    label: 'Edit a voucher' },
        { key: 'deleteVoucher',  label: 'Delete a voucher' },
        { key: 'editParty',      label: 'Edit a party' },
        { key: 'deleteParty',    label: 'Delete a party' },
        { key: 'editAccount',    label: 'Edit a cash/bank account' },
        { key: 'deleteAccount',  label: 'Delete a cash/bank account' },
        { key: 'editItem',       label: 'Edit a stock item' },
        { key: 'deleteItem',     label: 'Delete a stock item' },
        { key: 'deleteGroup',    label: 'Delete a ledger/stock group' },
        { key: 'editOpening',    label: 'Edit opening balances' },
        { key: 'newFinancialYear', label: 'Start a new financial year' },
        { key: 'manageUsers',    label: "Manage other users' access" },
        { key: 'createMasters',  label: 'Create parties, items, accounts (Masters)' },
        { key: 'postVouchers',   label: 'Post new vouchers (Sales, Purchase, Payment, Receipt, etc.)' },
        { key: 'viewReports',    label: 'View reports (Ledger, Sales Statement, GST Liability, etc.)' },
        { key: 'exportPrint',    label: 'Export / print (PDF, CSV, invoices)' },
        { key: 'rawAndConversion', label: 'View Seed Processing (lots, drying, processing, register)' },
        { key: 'seedProcessEdit',  label: 'Create / edit Seed Processing entries (lots, drying, processing)' },
        { key: 'seedProcessDelete', label: 'Delete Seed Processing entries (lots, drying, processing)' }
    ];

    // The role object a brand-new User account starts with — every
    // permission off, same as the old fixed Staff restriction, until an
    // admin explicitly turns something on for them.
    function blankPermissions() {
        const perms = {};
        PERMISSION_DEFS.forEach(p => { perms[p.key] = false; });
        return perms;
    }

    // True/false for one specific permission, for a given email (defaults
    // to the currently signed-in user). Admins always pass every check.
    // Handles both the new object shape and an older plain 'staff' string
    // (no permissions) so nothing breaks for an account created before
    // this feature existed.
    function hasPermission(permKey, email) {
        const who = email || currentUserEmail();
        if (!who) return false;
        if (userRoles[who] === 'admin') return true;
        const entry = userRoles[who];
        if (!entry || typeof entry === 'string') return false; // old 'staff' string, or no entry at all
        return !!entry[permKey];
    }

    // Panels that require a specific permission just to open. Anything
    // NOT listed here has always been open to any signed-in user (posting
    // the main voucher screen itself, viewing the dashboard, etc. are
    // intentionally left unrestricted — only the sensitive/admin-style
    // areas are gated).
    const PANEL_PERMISSIONS = {
        panelParty: 'createMasters', panelItem: 'createMasters', panelAccounts: 'createMasters',
        panelStockGroup: 'createMasters', panelLedgerGroup: 'createMasters',
        panelVoucherTypes: 'createMasters',
        panelRawPurchase: 'rawAndConversion', panelConversion: 'rawAndConversion',
        panelProcessedReport: 'rawAndConversion', panelRawPurchaseReport: 'rawAndConversion',
        panelLedger: 'viewReports', panelSalesStatement: 'viewReports', panelPurchaseReport: 'viewReports',
        panelGstLiability: 'viewReports', panelSubLedgerReport: 'viewReports', panelCashReport: 'viewReports',
        panelPendingReceivable: 'viewReports', panelPendingPayable: 'viewReports',
        panelTrialBalance: 'viewReports', panelCategoryDetail: 'viewReports',
        panelDaybook: 'viewReports', panelDeliveryNotes: 'viewReports',
        panelInvoiceGapCheck: 'viewReports',
        panelDealerScheme: 'dealerScheme'   // no one but an admin has this key, so admin-only
    };

    // ================================================================
    // DATE-WISE SORTING (shared by every ledger/report/transaction list)
    //
    // Sorts by the transaction's own Date field first (not by when it was
    // created — those can differ if a voucher is backdated). Same-day
    // entries keep the order they were actually entered in, using id as
    // a tiebreaker (ids are creation-time timestamps).
    //
    // sortDirFor(listKey) reads/remembers which direction ('desc'/'asc')
    // each individual list is currently showing, defaulting to 'desc'
    // (newest date first) the first time a list is opened.
    // ================================================================
    const listSortDirs = {};

    function sortDirFor(listKey) {
        if (!listSortDirs[listKey]) listSortDirs[listKey] = 'desc';
        return listSortDirs[listKey];
    }

    function toggleSortDir(listKey, rerenderFn) {
        listSortDirs[listKey] = (sortDirFor(listKey) === 'desc') ? 'asc' : 'desc';
        if (typeof rerenderFn === 'function') rerenderFn();
        else if (typeof window[rerenderFn] === 'function') window[rerenderFn]();
        updateSortToggleLabel(listKey);
    }

    // Keeps every "Sort: Newest first / Oldest first" button's label and
    // icon in sync with the list's actual current direction.
    function updateSortToggleLabel(listKey) {
        document.querySelectorAll(`[data-sort-toggle="${listKey}"]`).forEach(btn => {
            const dir = sortDirFor(listKey);
            btn.innerHTML = dir === 'desc'
                ? '&#8681; Newest first'
                : '&#8679; Oldest first';
        });
    }

    // Sorts an array of transaction-like objects (each with .date and .id)
    // by date, honoring the given list's current direction, with same-day
    // entries kept in entry order (ascending id) regardless of the overall
    // direction — so "added one after another" always reads top-to-bottom
    // the way it was actually entered, even when the list itself is newest-first.
    function sortByDate(rows, listKey) {
        const dir = sortDirFor(listKey);
        const mult = (dir === 'desc') ? -1 : 1;
        return rows.slice().sort((a, b) => {
            const dateA = new Date(a.date).getTime();
            const dateB = new Date(b.date).getTime();
            if (dateA !== dateB) return mult * (dateA - dateB);
            // Same-day tiebreak: follows the same Newest/Oldest First
            // direction as the date comparison above, so "Newest First"
            // genuinely means the most-recently-created entry on that day
            // shows at the top too — not just newer dates overall.
            return mult * (a.id - b.id);
        });
    }

    // Normalizes a name for duplicate-detection purposes only (never used
    // for display or storage) — lowercases, strips common punctuation, and
    // collapses whitespace, so "Ramesh Trader's" and "ramesh  traders" are
    // recognized as the same underlying name.
    function normalizeNameForDupCheck(str) {
        return (str || '')
            .toLowerCase()
            .replace(/['".,\-]/g, '')
            .replace(/\s+/g, ' ')
            .trim();
    }

    // Shows/hides the small inline "create a new group without leaving this
    // form" row used on both the Item form and the Account/Ledger form.
    function toggleQuickAdd(rowId) {
        document.getElementById(rowId).classList.toggle('active');
    }

    // ---- Tile / panel navigation ----
    // Which sub-menu each panel belongs to (so "Back" returns there).
    const PANEL_GROUP = {
        panelParty: 'groupMasters', panelItem: 'groupMasters', panelStockGroup: 'groupMasters',
        panelAccounts: 'groupMasters', panelLedgerGroup: 'groupMasters', panelGroupStock: 'groupMasters',
        panelOptional: 'groupMasters', panelVoucherTypes: 'groupMasters',
        panelAlter: 'groupMasters', panelAlterParty: 'groupMasters', panelAlterUnit: 'groupMasters',
        panelAlterVoucher: 'groupMasters', panelDataTransfer: 'groupMasters',
        panelPayments: 'groupTransactions',
        panelReceipts: 'groupTransactions', panelDaybook: 'groupTransactions',
        panelCustomVoucherList: 'groupTransactions',
        panelStock: 'groupReports',
        panelGroupLedgers: 'groupReports', panelStockItemView: 'groupReports',
        panelSubLedgerReport: 'groupReports', panelSalesStatement: 'groupReports', panelPurchaseReport: 'groupReports',
        panelGstLiability: 'groupReports',
        panelCashReport: 'groupReports', panelCategoryDetail: 'groupReports',
        panelPendingReceivable: 'groupReports', panelPendingPayable: 'groupReports',
        panelDeliveryNotes: 'groupTransactions',
        panelRawPurchase: 'groupTransactions', panelConversion: 'groupTransactions',
        panelProcessedReport: 'groupReports', panelRawPurchaseReport: 'groupReports', panelTrialBalance: 'groupReports',
        panelInvoiceGapCheck: 'groupReports',
        panelSeedLots: 'groupSeedProcessing', panelDrying: 'groupSeedProcessing',
        panelProcessingRegister: 'groupSeedProcessing',
        panelManageStaff: 'groupSettings'
    };
    let currentGroup = null;

    // ---------- Back-button navigation ----------
    // Every "open a screen" action below pushes one browser-history entry
    // paired with the function that restores the screen underneath it.
    // The hardware/gesture back button and the in-app "\u2190 Back" buttons
    // both end up popping that same stack, so either one steps back a
    // single screen instead of the back button exiting the whole app.
    const navBackStack = [];
    let navPendingAfterBack = null;
    function navPushState(uiBackFn) {
        navBackStack.push(uiBackFn);
        history.pushState({ nb: navBackStack.length }, document.title);
    }
    // If a queued back-handler throws (e.g. a modal trying to reopen
    // against a voucher that's since changed), silently swallowing it used
    // to leave whatever was on screen frozen — nothing responding to
    // further taps, since the stack of what-to-show-next was now out of
    // step with the browser's actual history position. The only way out
    // was to force-close and reopen the app. This puts the app back on a
    // working screen instead, every time.
    function recoverFromBrokenBack() {
        try {
            ['editModal', 'appNoticeModal', 'appConfirmModal'].forEach(id => {
                const el = document.getElementById(id);
                if (el) el.style.display = 'none';
            });
            unlockBodyScroll();
            if (!document.querySelector('.panel.active, .submenu.active')) {
                hideAllMenus();
                currentGroup = null;
                document.getElementById('tileMenu').style.display = 'block';
                setHomeDashboardVisible(true);
            }
        } catch (e) { /* nothing more we can safely do here */ }
    }
    window.addEventListener('popstate', function () {
        const fn = navBackStack.pop();
        if (fn) {
            try { fn(); } catch (e) { console.error('Back navigation failed:', e); recoverFromBrokenBack(); }
        }
        // A caller that needs to close the current screen and then open a
        // different one (e.g. the invoice modal's "Edit" button) defers the
        // "open" half until the close has actually finished, instead of
        // firing both in the same click — see closeInvoiceModal() call sites.
        if (navPendingAfterBack) {
            const next = navPendingAfterBack;
            navPendingAfterBack = null;
            try { next(); } catch (e) { console.error('Back navigation (pending) failed:', e); recoverFromBrokenBack(); }
        }
    });

    // Elements that belong to the home dashboard only — hidden the moment
    // any group/panel is opened, so that content appears right at the top
    // instead of below the whole dashboard, and restored only when back home.
    // ---------- Styled alert()/confirm() replacements ----------
    // Native alert()/confirm() block the whole page, can't be restyled, and
    // (for confirm) guard destructive actions with a dialog that's easy to
    // reflexively tap through. These swap in the app's own themed modals,
    // wired through the same back-button history stack as everything else.
    // alert() call sites throughout the file are untouched — window.alert
    // is simply redefined here. confirm() calls are converted individually
    // to `await confirmAsync(...)` since a synchronous return value can't
    // be faked with an async modal.
    function closeAppNotice() {
        document.getElementById('appNoticeModal').style.display = 'none';
        history.back();
    }
    function closeAppNoticeUI() {
        document.getElementById('appNoticeModal').style.display = 'none';
        unlockBodyScroll();
    }
    window.alert = function (message) {
        document.getElementById('appNoticeText').textContent = message;
        document.getElementById('appNoticeModal').style.display = 'flex';
        lockBodyScroll();
        navPushState(closeAppNoticeUI);
    };

    let appConfirmResolve = null;
    function closeAppConfirmUI() {
        const wasOpen = document.getElementById('appConfirmModal').style.display === 'flex';
        document.getElementById('appConfirmModal').style.display = 'none';
        if (wasOpen) unlockBodyScroll();
        if (appConfirmResolve) { const r = appConfirmResolve; appConfirmResolve = null; r(false); }
    }
    // Fired by the Cancel/OK buttons. Hides + resolves immediately (no
    // waiting on the async popstate round-trip) and also steps history
    // back so the pushed entry doesn't linger; the resulting popstate
    // still runs closeAppConfirmUI, but by then appConfirmResolve is
    // already null so it's a harmless no-op.
    function resolveAppConfirm(result) {
        const wasOpen = document.getElementById('appConfirmModal').style.display === 'flex';
        document.getElementById('appConfirmModal').style.display = 'none';
        if (wasOpen) unlockBodyScroll();
        const r = appConfirmResolve;
        appConfirmResolve = null;
        history.back();
        if (r) r(result === false && appConfirmTri ? 'other' : result);
    }
    // Destructive confirmations look different from routine ones: the
    // action button turns red and reads "Delete" rather than a neutral
    // "OK", so the dialog itself signals what's about to happen instead of
    // relying on the person having read the sentence above it.
    // tri: the second button answers 'other'; dismissing the box (Back) still answers false.
    let appConfirmTri = false;
    function confirmAsync(message, opts) {
        return new Promise(resolve => {
            appConfirmResolve = resolve;
            document.getElementById('appConfirmText').textContent = message;
            const okBtn = document.getElementById('appConfirmOkBtn');
            appConfirmTri = !!(opts && opts.tri);
            const cb = document.getElementById('appConfirmCancelBtn');
            if (cb) cb.textContent = (opts && opts.cancelText) || 'Cancel';
            // Auto-detected from the wording, so every existing delete call
            // gets the treatment without needing to be updated one by one.
            const danger = (opts && opts.danger !== undefined)
                ? opts.danger
                : /\b(delete|remove|erase|wipe|clear all|reset)\b/i.test(message || '');
            if (okBtn) {
                okBtn.classList.toggle('confirm-danger', !!danger);
                okBtn.textContent = (opts && opts.okText) ? opts.okText : (danger ? 'Delete' : 'OK');
            }
            document.getElementById('appConfirmModal').style.display = 'flex';
            lockBodyScroll();
            navPushState(closeAppConfirmUI);
        });
    }

    // ---------- Light/dark mode ----------
    function updateThemeToggleIcon() {
        const icon = document.getElementById('themeToggleIcon');
        if (icon) icon.innerHTML = document.body.classList.contains('dark-mode') ? '&#9728;&#65039;' : '&#127769;';
    }
    function toggleTheme() {
        const isDark = document.body.classList.toggle('dark-mode');
        localStorage.setItem('sds_theme', isDark ? 'dark' : 'light');
        updateThemeToggleIcon();
    }
    updateThemeToggleIcon(); // reflect whatever the inline head script already applied

    function renderAuditTrail() {
        const body = document.getElementById('auditBody');
        if (!body) return;
        const actionFilter = (document.getElementById('auditActionFilter') || {}).value || '';
        const q = ((document.getElementById('auditSearch') || {}).value || '').trim().toLowerCase();

        const rows = auditLog.filter(e => {
            if (actionFilter && e.action !== actionFilter) return false;
            if (!q) return true;
            return [e.invNo, e.party, e.user, e.type].some(v => (v || '').toLowerCase().includes(q));
        });

        const countEl = document.getElementById('auditCount');
        if (countEl) {
            countEl.innerText = rows.length === auditLog.length
                ? `${rows.length} entries`
                : `${rows.length} of ${auditLog.length} entries`;
        }

        if (!rows.length) {
            body.innerHTML = '<tr><td colspan="6" style="text-align:center; color:var(--text-muted);">No matching activity yet.</td></tr>';
            return;
        }

        const colour = a => a === 'Deleted' ? 'var(--danger)'
                        : a === 'Edited'  ? 'var(--warning)'
                        : 'var(--success)';

        body.innerHTML = rows.map(e => {
            const d = new Date(e.at);
            const when = isNaN(d) ? '-' : d.toLocaleString('en-IN', {
                day: '2-digit', month: 'short', year: 'numeric',
                hour: '2-digit', minute: '2-digit', hour12: true
            });
            return `<tr>
                <td style="white-space:nowrap;">${escapeHtml(when)}</td>
                <td><strong style="color:${colour(e.action)};">${escapeHtml(e.action)}</strong></td>
                <td><strong>${escapeHtml(e.invNo || '-')}</strong>${e.type ? `<div style="font-size:0.75rem; color:var(--text-muted);">${escapeHtml(e.type)}</div>` : ''}</td>
                <td>${escapeHtml(e.party || '-')}</td>
                <td style="font-family:'JetBrains Mono',monospace;">\u20B9${(e.amount || 0).toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>
                <td style="font-size:0.8rem;">${escapeHtml(e.user || 'unknown')}</td>
            </tr>`;
        }).join('');
    }

    function setHomeDashboardVisible(visible) {
        const ids = ['todaySalesCard', 'homeDashboardSummary', 'extrasBar', 'backupBanner', 'recentTxnCard', 'dataLoadingBanner'];
        ids.forEach(id => {
            const el = document.getElementById(id);
            if (el) el.style.display = visible ? '' : 'none';
        });
    }

    // Short vibration on key actions. At a counter you're often handing over
    // goods rather than watching the screen, so a buzz confirms a voucher
    // saved without having to look. Wrapped in a try/catch and a support
    // check because iOS Safari doesn't implement the Vibration API at all —
    // there it simply does nothing rather than throwing.
    // iOS Safari has a well-known class of bug where a position:fixed
    // overlay can fail to repaint properly over a background that's still
    // independently scrollable underneath it \u2014 the fixed layer visually
    // "loses" its grip and whatever's behind bleeds through, especially in
    // an installed (standalone) PWA. This showed up as the invoice popup
    // overlapping with the report open behind it. The standard, reliable
    // fix is to make the background genuinely NOT scrollable the moment any
    // modal is open \u2014 not just visually covered \u2014 so there's nothing left
    // for iOS to mis-render. Plain `overflow:hidden` on body is known to
    // still let iOS rubber-band scroll through in some cases, so this pins
    // the body itself as position:fixed at its current scroll offset, which
    // is the technique that actually holds on iOS, and restores the exact
    // scroll position on unlock. A depth counter means nested modals (e.g.
    // a confirm dialog opened from inside the edit modal) don't unlock the
    // background until the outermost one has actually closed.
    let __scrollLockDepth = 0;
    let __scrollLockY = 0;
    function lockBodyScroll() {
        if (__scrollLockDepth === 0) {
            __scrollLockY = window.scrollY || document.documentElement.scrollTop || 0;
            document.body.style.position = 'fixed';
            document.body.style.top = (-__scrollLockY) + 'px';
            document.body.style.left = '0';
            document.body.style.right = '0';
            document.body.style.width = '100%';
        }
        __scrollLockDepth++;
    }
    function unlockBodyScroll() {
        __scrollLockDepth = Math.max(0, __scrollLockDepth - 1);
        if (__scrollLockDepth === 0) {
            document.body.style.position = '';
            document.body.style.top = '';
            document.body.style.left = '';
            document.body.style.right = '';
            document.body.style.width = '';
            window.scrollTo(0, __scrollLockY);
        }
    }

    function haptic(kind) {
        try {
            if (!navigator.vibrate) return;
            if (kind === 'success') navigator.vibrate([12, 40, 18]);   // posted
            else if (kind === 'error') navigator.vibrate([40, 60, 40]); // failed
            else navigator.vibrate(10);                                 // tap
        } catch (e) { /* vibration unavailable — not worth surfacing */ }
    }

    // Marks the screen that's about to appear with a direction so the CSS
    // can slide it in the right way. Re-adding the class after a reflow is
    // what lets the same animation replay on every navigation.
    function playNav(el, dir) {
        if (!el) return;
        el.classList.remove('nav-forward', 'nav-back');
        void el.offsetWidth;
        el.classList.add(dir);
    }

    // One delegated listener rather than wiring every button: tiles and
    // dashboard menu items are re-rendered often, so per-element handlers
    // would need re-attaching each time.
    document.addEventListener('click', function (e) {
        if (e.target.closest('.tile, .dash-menu-item, .back-btn, .dash-voucher-btn')) haptic('tap');
    }, true);

    function hideAllMenus() {
        document.getElementById('tileMenu').style.display = 'none';
        setHomeDashboardVisible(false);
        document.querySelectorAll('.submenu').forEach(s => s.classList.remove('active'));
        document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
    }

    // Top-level: reveal a sub-menu of options.
    function openGroup(groupId) {
        hideAllMenus();
        currentGroup = groupId;
        document.getElementById(groupId).classList.add('active');
        playNav(document.getElementById(groupId), 'nav-forward');
        navPushState(backToGroupsUI);
        window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    // Back from a sub-menu to the three top groups — called by the in-app
    // Back button. Just steps the browser back one entry; the actual UI
    // restore happens in backToGroupsUI() via the popstate handler above,
    // so hardware/gesture back and the in-app button behave identically.
    function backToGroups() { history.back(); }
    function backToGroupsUI() {
        hideAllMenus();
        currentGroup = null;
        document.getElementById('tileMenu').style.display = 'block';
        playNav(document.getElementById('tileMenu'), 'nav-back');
        setHomeDashboardVisible(true);
        window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    // Open a specific panel (remembers which sub-menu it belongs to).
    function openPanel(id) {
        const requiredPerm = PANEL_PERMISSIONS[id];
        if (requiredPerm && !isAdmin() && !hasPermission(requiredPerm)) {
            alert("Your account doesn't have access to this. Ask an admin to enable it for you under Admin \u2192 Users.");
            return;
        }
        // Capture what's actually on screen right now, before hideAllMenus()
        // wipes it — this is what "back" needs to restore. PANEL_GROUP below
        // still sets currentGroup (used elsewhere for e.g. permission
        // context), but it's a guess at which group a panel *conceptually*
        // belongs to, not proof that group's screen was ever shown: a
        // dashboard shortcut like "Pending to Pay" opens panelPendingPayable
        // directly, skipping the Reports group screen entirely. Restoring
        // "Reports" on back in that case would show a screen with no real
        // history entry behind it — back from there has nowhere left to go.
        // Generalized from "submenu only" to "whatever screen was actually
        // showing" \u2014 a panel can now open FROM another panel (a hub screen
        // full of tiles, rather than only from a top-level group), and Back
        // needs to return to THAT panel, not skip past it to the dashboard.
        const activeScreen = document.querySelector('.submenu.active, .panel.active');
        const previousGroupId = activeScreen ? activeScreen.id : null;
        hideAllMenus();
        currentGroup = PANEL_GROUP[id] || null;
        const panel = document.getElementById(id);
        panel.classList.add('active');
        playNav(panel, 'nav-forward');
        // Pushed here (not at the end) so that a branch below which itself
        // calls closePanel() — e.g. the Users permission check — pops
        // exactly this one entry instead of the one underneath it.
        navPushState(() => closePanelUI(previousGroupId));
        if (id === 'panelVoucher') { if (!postEditOpening) exitPostEditMode(); toggleVoucherMode(); }
        if (id === 'panelPayments') renderCashList('Payment');
        if (id === 'panelReceipts') renderCashList('Receipt');
        if (id === 'panelDealerScheme') dsRender();
        if (id === 'panelDaybook') clearSelection('daybook');
        if (id === 'panelOptional') renderOptional();
        if (id === 'panelSubLedgerReport') renderSubLedgerReport();
        if (id === 'panelPendingReceivable') renderPendingReceivable();
        if (id === 'panelPendingPayable') renderPendingPayable();
        if (id === 'panelSalesStatement') renderSalesStatement();
        if (id === 'panelPurchaseReport') renderPurchaseReport();
        if (id === 'panelGstLiability') renderGstLiability();
        if (id === 'panelGstItemWise') { onGiwFilterChange(); }
        if (id === 'panelDeliveryNotes') renderDeliveryNotes();
        if (id === 'panelCashReport') renderCashReport();
        if (id === 'panelVoucherTypes') renderVoucherTypes();
        if (id === 'panelAlterParty') renderAlterParty();
        if (id === 'panelAlterUnit') renderAlterUnits();
        if (id === 'panelAlterVoucher') renderAlterVoucherSearch();
        if (id === 'panelRawPurchase') { populateRawPurchaseDropdowns(); document.getElementById('rpDate').valueAsDate = new Date(); }
        if (id === 'panelConversion') { populateConversionDropdowns(); document.getElementById('cvDate').valueAsDate = new Date(); }
        if (id === 'panelProcessedReport') renderProcessedReport();
        if (id === 'panelRawPurchaseReport') renderRawPurchaseReport();
        if (id === 'panelTrialBalance') renderTrialBalance();
        if (id === 'panelInvoiceGapCheck') renderInvoiceGapCheck();
        // These were previously kept fresh by every render() call; now that
        // render() skips hidden panels, they refresh as they open.
        if (id === 'panelStock') renderStockSummary();
        if (id === 'panelStockGroup' || id === 'panelLedgerGroup' || id === 'panelGroupStock') renderGroupTables();
        if (id === 'panelInvoices') { onInvoicePeriodChange(); setInvoiceFilter(invoiceFilter); }
        // Daybook is skipped during the global render() for speed, so it
        // rebuilds here when its own panel is opened.
        if (id === 'panelDaybook') render();
        if (id === 'panelSeedLots') {
            if (!document.getElementById('slDate').value) document.getElementById('slDate').value = todayKey();
            renderSeedLots();
        }
        if (id === 'panelDrying') {
            populateLotDropdowns();
            if (!document.getElementById('dryDateIn').value) document.getElementById('dryDateIn').value = todayKey();
            renderDrying();
        }
        if (id === 'panelRawPurchase') { populateLotDropdowns(); onRpUnitChange(); }
        if (id === 'panelConversion') { populateLotDropdowns(); }
        if (id === 'panelProcessingRegister') { renderProcessingRegister(); }
        if (id === 'panelAuditTrail') renderAuditTrail();
        if (id === 'panelBackfillGst') {
            const { vouchers, lines } = countGstBackfillCandidates();
            document.getElementById('backfillGstSummary').innerText = vouchers
                ? `${lines} line(s) across ${vouchers} sale(s) don't have this yet.`
                : 'Nothing to fix — every sale already has this.';
        }
        if (id === 'panelManageStaff') {
            if (!isAdmin() && !hasPermission('manageUsers')) { alert("Only an admin, or a user with 'Manage other users' access' turned on, can open Users."); closePanel(); return; }
            renderManageStaff();
        }
        window.scrollTo({ top: 0, behavior: 'smooth' });
        autofocusFirstField(panel);
    }

    // Focuses the first sensible field in a just-opened panel, so someone
    // can start typing right away instead of tapping into the form first —
    // most useful on Post Voucher and the various Add/Edit master forms.
    // Skips date fields (focusing one can pop a native date picker the
    // person didn't ask for) and anything hidden/disabled/readonly; falls
    // through to whatever the next real field is, so e.g. Post Voucher
    // lands on Voucher Type rather than Date.
    function autofocusFirstField(panel) {
        // Selects are deliberately excluded: focusing a <select> on a phone
        // pops its option list open, so opening a screen whose first field
        // is a dropdown (Stock Summary's Category filter) threw the picker
        // up before the person had even looked at the page. Text inputs are
        // still focused, since a keyboard there is usually what's wanted.
        const field = panel.querySelector(
            'input:not([type="hidden"]):not([type="date"]):not([disabled]):not([readonly]), textarea:not([disabled])'
        );
        if (!field) return;
        // A short delay lets the panel's own layout/scroll settle first —
        // focusing mid-transition can jump the page in an odd direction.
        setTimeout(() => field.focus(), 60);
    }

    // Back from a panel → return to whichever screen was actually showing
    // before it opened (a group's tile list, or straight to home if the
    // panel was opened directly from a dashboard shortcut).
    function closePanel() { history.back(); }
    function closePanelUI(previousGroupId) {
        exitPostEditMode();
        hideAllMenus();
        if (previousGroupId) {
            currentGroup = previousGroupId;
            const g = document.getElementById(previousGroupId);
            g.classList.add('active');
            playNav(g, 'nav-back');
            // Restoring a panel this way just re-shows its existing DOM —
            // unlike openPanel(), it doesn't re-run that panel's render
            // function. For the ledger specifically that matters: the "+"
            // button above can post a new voucher and come straight back
            // here, so the statement needs to reload, not show what it had
            // before that voucher existed.
            if (previousGroupId === 'panelLedger' && lastLedger
                && document.getElementById('ledgerPrintArea').style.display === 'block') {
                openLedgerStatement(lastLedger.kind, lastLedger.id);
            }
        } else {
            currentGroup = null;
            document.getElementById('tileMenu').style.display = 'block';
            playNav(document.getElementById('tileMenu'), 'nav-back');
            setHomeDashboardVisible(true);
        }
        window.scrollTo({ top: 0, behavior: 'smooth' });
    }

  
    document.getElementById('partyForm').addEventListener('submit', async (e) => {  
        e.preventDefault();  
        const groupId = document.getElementById('pGroup').value;
        if (!groupId) return alert("Please select a Ledger Group (or create one with + New).");

        const newPartyName = document.getElementById('pName').value.trim();
        const normalizedNewParty = normalizeNameForDupCheck(newPartyName);
        const similarParty = parties.find(p => normalizeNameForDupCheck(p.name) === normalizedNewParty);
        if (similarParty) {
            const proceed = await confirmAsync(`A party named "${similarParty.name}" already exists.\n\nAdd "${newPartyName}" anyway as a separate party?`);
            if (!proceed) return;
        }

        const openingAmt = Math.abs(parseFloat(document.getElementById('pOpening').value) || 0);
        const openingSign = document.getElementById('pOpeningType').value === 'Cr' ? -1 : 1;

        parties.push({  
            id: newId(parties),  
            type: document.getElementById('pType').value,
            name: document.getElementById('pName').value.trim(),  
            phone: document.getElementById('pPhone').value.trim(),  
            gstin: document.getElementById('pGstin').value.trim(),
            address: document.getElementById('pAddress').value.trim(),
            groupId: groupId,
            opening: openingAmt * openingSign,
            openingAsOf: '2000-01-01'
        });  
        localStorage.setItem('tally_mob_parties', JSON.stringify(parties));
        syncCloud();  
        document.getElementById('pGroupQuickAdd').classList.remove('active');
        document.getElementById('pGroupQuickInput').value = '';
        document.getElementById('pOpening').value = '0';
        document.getElementById('pOpeningType').value = 'Dr';
        e.target.reset();  
        render();  
    });  

    // Create a Ledger Group on the fly from inside the Party form, Tally-style.
    function quickAddLedgerGroupForParty() {
        const input = document.getElementById('pGroupQuickInput');
        const name = input.value.trim();
        if (!name) return alert("Enter a group name first.");
        const nature = document.getElementById('pGroupQuickNature').value;
        const newGroup = { id: newId(ledgerGroups), name, nature };
        ledgerGroups.push(newGroup);
        localStorage.setItem('tally_mob_ledgergroups', JSON.stringify(ledgerGroups));
        syncCloud();
        populateGroupDropdowns();
        document.getElementById('pGroup').value = newGroup.id;
        input.value = '';
        document.getElementById('pGroupQuickAdd').classList.remove('active');
        renderGroupTables();
    }
  
    function toggleCustomUom() {
        const sel = document.getElementById('itemUom').value;
        const wrap = document.getElementById('customUomWrap');
        wrap.style.display = (sel === '__CUSTOM__') ? 'block' : 'none';
    }

    // ---- Alter Party (edit an existing party's details) ----
    function renderAlterParty() {
        const body = document.getElementById('alterPartyBody');
        body.innerHTML = '';
        if (parties.length === 0) {
            body.innerHTML = '<tr><td colspan="5" style="text-align:center; color:var(--text-muted);">No parties yet.</td></tr>';
            return;
        }
        parties.forEach(p => {
            const bal = partyBalance(p.id);
            body.insertAdjacentHTML('beforeend', `
                <tr>
                    <td><strong>${escapeHtml(p.name)}</strong></td>
                    <td>${escapeHtml(p.type)}</td>
                    <td>${escapeHtml(p.phone || '-')}</td>
                    <td style="color:${bal >= 0 ? 'var(--success)' : 'var(--danger)'};">\u20B9${Math.abs(bal).toLocaleString('en-IN', {minimumFractionDigits: 2})} ${bal >= 0 ? 'Dr' : 'Cr'}</td>
                    <td style="display:flex; gap:6px;">
                        <button onclick="editPartyAlter(${p.id})" style="padding:4px 10px; font-size:0.75rem; width:auto;">Edit</button>
                        <button onclick="deleteParty(${p.id})" class="btn-danger" style="padding:4px 10px; font-size:0.75rem;">Delete</button>
                    </td>
                </tr>
            `);
        });
    }

    // Deletes a party outright — only allowed when nothing references it
    // (no vouchers posted against it, no non-zero opening/closing balance),
    // same safety pattern used for deleting an account/item/group. This
    // prevents Ledger/Statement history from ever pointing at a party that
    // no longer exists.
    async function deleteParty(partyId) {
        if (!isAdmin() && !hasPermission('deleteParty')) return alert("Only an admin, or a user with 'Delete a party' turned on, can delete a party.");
        const p = parties.find(x => x.id == partyId);
        if (!p) return;

        // A Journal voucher doesn't carry partyId — it points at each side
        // through journalDebit/journalCredit instead. Checking only partyId
        // would let a party used solely in journals be deleted, leaving
        // those journals pointing at a ledger that no longer exists.
        const used = transactions.some(t =>
            t.partyId == partyId
            || (t.journalDebit && t.journalDebit.kind === 'party' && t.journalDebit.id == partyId)
            || (t.journalCredit && t.journalCredit.kind === 'party' && t.journalCredit.id == partyId)
        );
        if (used) return alert(`Cannot delete "${p.name}" — it has vouchers linked to it. Delete or reassign those first.`);

        const bal = partyBalance(partyId);
        if (Math.abs(bal) > 0.005) return alert(`Cannot delete "${p.name}" — it still has an outstanding balance of \u20B9${Math.abs(bal).toLocaleString('en-IN', {minimumFractionDigits: 2})} ${bal >= 0 ? 'Dr' : 'Cr'}. Clear the balance first.`);

        if (!(await confirmAsync(`Delete party "${p.name}"? This cannot be undone.`))) return;
        parties = parties.filter(x => x.id != partyId);
        localStorage.setItem('tally_mob_parties', JSON.stringify(parties));
        syncCloud();
        renderAlterParty();
        render();
    }

    function editPartyAlter(partyId) {
        const p = parties.find(x => x.id == partyId);
        if (!p) return;

        // Populate the ledger-group dropdown fresh each time (groups may
        // have changed since the page loaded).
        const groupSel = document.getElementById('apGroup');
        groupSel.innerHTML = '<option value="">-- Select Group --</option>';
        ledgerGroups.forEach(g => groupSel.insertAdjacentHTML('beforeend', `<option value="${g.id}">${escapeHtml(g.name)} (${g.nature})</option>`));

        document.getElementById('apEditId').value = p.id;
        document.getElementById('apType').value = p.type;
        document.getElementById('apPhone').value = p.phone || '';
        document.getElementById('apName').value = p.name;
        groupSel.value = p.groupId || '';
        document.getElementById('apGstin').value = p.gstin || '';
        document.getElementById('apOpening').value = Math.abs(p.opening || 0);
        document.getElementById('apOpeningType').value = (p.opening || 0) < 0 ? 'Cr' : 'Dr';
        document.getElementById('apOpeningAsOf').value = p.openingAsOf || '2000-01-01';
        document.getElementById('apAddress').value = p.address || '';
        document.getElementById('alterPartyForm').style.display = 'grid';
        window.scrollTo({ top: document.getElementById('alterPartyForm').offsetTop - 20, behavior: 'smooth' });
    }

    function cancelAlterParty() {
        document.getElementById('alterPartyForm').style.display = 'none';
        document.getElementById('alterPartyForm').reset();
        document.getElementById('apEditId').value = '';
    }

    document.getElementById('alterPartyForm').addEventListener('submit', (e) => {
        e.preventDefault();
        if (!isAdmin() && !hasPermission('editParty')) return alert("Only an admin, or a user with 'Edit a party' turned on, can edit a party.");
        const editId = document.getElementById('apEditId').value;
        const p = parties.find(x => x.id == editId);
        if (!p) return;
        const groupId = document.getElementById('apGroup').value;
        if (!groupId) return alert("Please select a Ledger Group.");

        p.type = document.getElementById('apType').value;
        p.phone = document.getElementById('apPhone').value.trim();
        p.name = document.getElementById('apName').value.trim();
        p.groupId = groupId;
        p.gstin = document.getElementById('apGstin').value.trim();
        p.address = document.getElementById('apAddress').value.trim();

        const openingAmt = Math.abs(parseFloat(document.getElementById('apOpening').value) || 0);
        const openingSign = document.getElementById('apOpeningType').value === 'Cr' ? -1 : 1;
        const newOpening = openingAmt * openingSign;
        const newOpeningAsOf = document.getElementById('apOpeningAsOf').value || '2000-01-01';
        if ((newOpening !== (p.opening || 0) || newOpeningAsOf !== (p.openingAsOf || '2000-01-01')) && !isAdmin() && !hasPermission('editOpening')) {
            return alert("You don't have access to change a party's Opening Balance. The rest of your changes were not saved either — please undo the Opening Balance edit and try again.");
        }
        p.opening = newOpening;
        p.openingAsOf = newOpeningAsOf;

        localStorage.setItem('tally_mob_parties', JSON.stringify(parties));
        syncCloud();
        cancelAlterParty();
        render();
        renderAlterParty();
        alert(`${p.name} updated.`);
    });

    document.getElementById('itemForm').addEventListener('submit', async (e) => {  
        e.preventDefault();  
        let uom = document.getElementById('itemUom').value;
        if (uom === '__CUSTOM__') {
            uom = document.getElementById('itemUomCustom').value.trim();
            if (!uom) return alert("Please enter a custom unit name.");
        }
        const groupId = document.getElementById('itemGroup').value;
        if (!groupId) return alert("Please select a Stock Group (or create one with + New).");

        const editId = document.getElementById('itemEditId').value;
        // This field is labelled "Opening Qty" but doubles as the everyday
        // way to correct current stock (after a physical count, spoilage,
        // etc.), so what's typed here is always the CURRENT stock the item
        // should show right after saving — not a fixed starting point.
        // openingQty is back-solved so that opening + net ledger activity
        // so far reproduces exactly that figure; every future Purchase/Sale
        // still moves stock normally from there. See recalcStockFromLedger.
        const desiredQty = parseFloat(document.getElementById('itemQty').value) || 0;
        const netSoFar = editId ? (netLedgerQtyByItem()[editId] || 0) : 0; // 0 for a brand-new item — nothing can reference it yet
        const data = {
            name: document.getElementById('itemName').value.trim(),  
            groupId: groupId,
            hsn: document.getElementById('itemHsn').value.trim(),  
            uom: uom,  
            openingQty: desiredQty - netSoFar,
            rate: parseFloat(document.getElementById('itemRate').value) || 0,  
            gstRate: parseFloat(document.getElementById('itemGst').value) || 0,
            packKg: parseFloat(document.getElementById('itemPackKg').value) || 0
        };

        if (editId) {
            if (!isAdmin() && !hasPermission('editItem')) return alert("Only an admin, or a user with 'Edit a stock item' turned on, can edit a stock item.");
            const item = stockItems.find(s => s.id == editId);
            if (item) Object.assign(item, data);
        } else {
            const normalizedNewItem = normalizeNameForDupCheck(data.name);
            const similarItem = stockItems.find(s => normalizeNameForDupCheck(s.name) === normalizedNewItem);
            if (similarItem) {
                const proceed = await confirmAsync(`A stock item named "${similarItem.name}" already exists.\n\nAdd "${data.name}" anyway as a separate item?`);
                if (!proceed) return;
            }
            stockItems.push({ id: newId(stockItems), ...data });
        }
        localStorage.setItem('tally_mob_stock', JSON.stringify(stockItems));
        syncCloud();  
        cancelItemEdit();
        render();
        if (/^(bag|pkt|pcs|box)$/i.test(data.uom) && !itemPackKg(data)) {
            alert(`"${data.name}" has no pack weight. Enter the weight per ${data.uom.toLowerCase()} (e.g. 20 kg) in Pack weight, or put it in the name like "20 kg", so quintal conversion works.`);
        }
    });

    function editItem(itemId) {
        const item = stockItems.find(s => s.id == itemId);
        if (!item) return;
        document.getElementById('itemEditId').value = item.id;
        document.getElementById('itemName').value = item.name;
        document.getElementById('itemGroup').value = item.groupId || '';
        document.getElementById('itemHsn').value = item.hsn;
        document.getElementById('itemQty').value = item.qty;
        document.getElementById('itemRate').value = item.rate;
        document.getElementById('itemGst').value = item.gstRate;
        document.getElementById('itemPackKg').value = item.packKg || '';

        const uomSel = document.getElementById('itemUom');
        const preset = Array.from(uomSel.options).some(o => o.value === item.uom && o.value !== '__CUSTOM__');
        if (preset) {
            uomSel.value = item.uom;
            document.getElementById('customUomWrap').style.display = 'none';
        } else {
            uomSel.value = '__CUSTOM__';
            document.getElementById('customUomWrap').style.display = 'block';
            document.getElementById('itemUomCustom').value = item.uom;
        }

        document.getElementById('itemPanelTitle').innerText = 'Edit Stock Item';
        document.getElementById('itemSubmitBtn').innerText = 'Save Changes';
        document.getElementById('itemCancelBtn').style.display = 'block';
        openPanel('panelItem');
    }

    function cancelItemEdit() {
        document.getElementById('itemForm').reset();
        document.getElementById('itemEditId').value = '';
        document.getElementById('customUomWrap').style.display = 'none';
        document.getElementById('itemGroupQuickAdd').classList.remove('active');
        document.getElementById('itemGroupQuickInput').value = '';
        document.getElementById('itemPanelTitle').innerText = 'Add Stock Item';
        document.getElementById('itemSubmitBtn').innerText = 'Create Stock Item';
        document.getElementById('itemCancelBtn').style.display = 'none';
    }

    // ---- Alter Unit (rename a UOM everywhere it's used, Tally-style) ----
    // Units aren't a separate master list in this app — they're the free-text
    // "uom" field stored on each stock item and on each voucher line. Altering
    // a unit means finding every distinct name in use and, on rename, sweeping
    // both stockItems and every transaction's line items so nothing is left
    // referencing the old name.
    function collectDistinctUnits() {
        const counts = {};
        stockItems.forEach(i => {
            if (!i.uom) return;
            counts[i.uom] = (counts[i.uom] || 0) + 1;
        });
        return counts;
    }

    function renderAlterUnits() {
        const body = document.getElementById('alterUnitBody');
        body.innerHTML = '';
        const counts = collectDistinctUnits();
        const names = Object.keys(counts).sort((a, b) => a.localeCompare(b));
        if (names.length === 0) {
            body.innerHTML = '<tr><td colspan="3" style="text-align:center; color:var(--text-muted);">No units in use yet.</td></tr>';
            return;
        }
        names.forEach(name => {
            body.insertAdjacentHTML('beforeend', `
                <tr>
                    <td><strong>${escapeHtml(name)}</strong></td>
                    <td>${counts[name]} item(s)</td>
                    <td><button onclick="startAlterUnit('${escapeHtml(name)}')" style="padding:4px 10px; font-size:0.75rem; width:auto;">Rename</button></td>
                </tr>
            `);
        });
    }

    function startAlterUnit(name) {
        document.getElementById('auOldName').value = name;
        document.getElementById('auNewName').value = name;
        document.getElementById('alterUnitForm').style.display = 'grid';
        window.scrollTo({ top: document.getElementById('alterUnitForm').offsetTop - 20, behavior: 'smooth' });
    }

    function cancelAlterUnit() {
        document.getElementById('alterUnitForm').style.display = 'none';
        document.getElementById('alterUnitForm').reset();
        document.getElementById('auOldName').value = '';
    }

    document.getElementById('alterUnitForm').addEventListener('submit', (e) => {
        e.preventDefault();
        const oldName = document.getElementById('auOldName').value;
        const newName = document.getElementById('auNewName').value.trim();
        if (!newName) return alert("Enter a new unit name.");
        if (newName === oldName) { cancelAlterUnit(); return; }

        let itemsChanged = 0, lineChanged = 0;
        stockItems.forEach(i => {
            if (i.uom === oldName) { i.uom = newName; itemsChanged++; }
        });
        transactions.forEach(t => {
            (t.items || []).forEach(line => {
                if (line.uom === oldName) { line.uom = newName; lineChanged++; }
            });
        });

        localStorage.setItem('tally_mob_stock', JSON.stringify(stockItems));
        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        syncCloud();

        cancelAlterUnit();
        render();
        renderAlterUnits();
        alert(`Renamed "${oldName}" to "${newName}" across ${itemsChanged} item(s) and ${lineChanged} voucher line(s).`);
    });

    // ---- Stock Groups (Tally-style "Under Group" for items) ----
    document.getElementById('stockGroupForm').addEventListener('submit', (e) => {
        e.preventDefault();
        const name = document.getElementById('stockGroupName').value.trim();
        const editId = document.getElementById('stockGroupEditId').value;
        if (editId) {
            const g = stockGroups.find(s => s.id == editId);
            if (g) g.name = name;
        } else {
            stockGroups.push({ id: newId(stockGroups), name });
        }
        localStorage.setItem('tally_mob_stockgroups', JSON.stringify(stockGroups));
        syncCloud();
        cancelStockGroupEdit();
        render();
    });

    function editStockGroup(groupId) {
        const g = stockGroups.find(s => s.id == groupId);
        if (!g) return;
        document.getElementById('stockGroupEditId').value = g.id;
        document.getElementById('stockGroupName').value = g.name;
        document.getElementById('stockGroupPanelTitle').innerText = 'Edit Stock Group';
        document.getElementById('stockGroupSubmitBtn').innerText = 'Save Changes';
        document.getElementById('stockGroupCancelBtn').style.display = 'block';
        openPanel('panelStockGroup');
    }

    function cancelStockGroupEdit() {
        document.getElementById('stockGroupForm').reset();
        document.getElementById('stockGroupEditId').value = '';
        document.getElementById('stockGroupPanelTitle').innerText = 'Stock Groups';
        document.getElementById('stockGroupSubmitBtn').innerText = 'Create Stock Group';
        document.getElementById('stockGroupCancelBtn').style.display = 'none';
    }

    async function deleteStockGroup(groupId) {
        if (!isAdmin() && !hasPermission('deleteGroup')) return alert("Only an admin, or a user with 'Delete a ledger/stock group' turned on, can delete a group.");
        const used = stockItems.some(i => i.groupId == groupId);
        if (used) return alert("Cannot delete a group that has stock items in it. Move those items to another group first.");
        const g = stockGroups.find(s => s.id == groupId);
        if (g && await confirmAsync(`Delete stock group "${g.name}"?`)) {
            stockGroups = stockGroups.filter(s => s.id != groupId);
            localStorage.setItem('tally_mob_stockgroups', JSON.stringify(stockGroups));
            syncCloud();
            render();
        }
    }

    // Create a Stock Group on the fly from inside the Item form, Tally-style.
    // ---- Sub-Ledger / Category helpers ----
    function populateSubLedgerDropdown() {
        const sel = document.getElementById('vSubLedger');
        if (!sel) return;
        const prev = sel.value;
        sel.innerHTML = '<option value="">-- Select Category --</option>';
        subLedgers.forEach(name => {
            sel.insertAdjacentHTML('beforeend', `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`);
        });
        if (prev && subLedgers.includes(prev)) sel.value = prev;
    }

    function quickAddSubLedger() {
        const input = document.getElementById('subLedgerQuickInput');
        const name = input.value.trim();
        if (!name) return alert("Enter a category name first.");
        if (subLedgers.some(s => s.toLowerCase() === name.toLowerCase())) {
            return alert("That category already exists.");
        }
        subLedgers.push(name);
        localStorage.setItem('tally_mob_subledgers', JSON.stringify(subLedgers));
        syncCloud();
        populateSubLedgerDropdown();
        document.getElementById('vSubLedger').value = name;
        input.value = '';
        document.getElementById('subLedgerQuickAdd').classList.remove('active');
    }

    function quickAddStockGroup() {
        const input = document.getElementById('itemGroupQuickInput');
        const name = input.value.trim();
        if (!name) return alert("Enter a group name first.");
        const newGroup = { id: newId(stockGroups), name };
        stockGroups.push(newGroup);
        localStorage.setItem('tally_mob_stockgroups', JSON.stringify(stockGroups));
        syncCloud();
        populateGroupDropdowns();
        document.getElementById('itemGroup').value = newGroup.id;
        input.value = '';
        document.getElementById('itemGroupQuickAdd').classList.remove('active');
        renderGroupTables();
    }

    // ---- Cash / Bank / Capital accounts ----
    document.getElementById('accountForm').addEventListener('submit', (e) => {
        e.preventDefault();
        const groupId = document.getElementById('acctGroup').value;
        if (!groupId) return alert("Please select a Ledger Group (or create one with + New).");

        const editId = document.getElementById('acctEditId').value;
        const data = {
            name: document.getElementById('acctName').value.trim(),
            type: document.getElementById('acctType').value,
            groupId: groupId,
            opening: parseFloat(document.getElementById('acctOpening').value) || 0,
            openingAsOf: document.getElementById('acctOpeningAsOf').value || '2000-01-01'
        };
        if (editId) {
            const acc = accounts.find(a => a.id == editId);
            if (!acc) return;
            if (!isAdmin() && !hasPermission('editAccount')) return alert("Only an admin, or a user with 'Edit a cash/bank account' turned on, can edit an account.");
            if ((data.opening !== (acc.opening || 0) || data.openingAsOf !== (acc.openingAsOf || '2000-01-01')) && !isAdmin() && !hasPermission('editOpening')) {
                return alert("You don't have access to change an account's Opening Balance. The rest of your changes were not saved either — please undo the Opening Balance edit and try again.");
            }
            Object.assign(acc, data);
        } else {
            accounts.push({ id: newId(accounts), ...data });
        }
        localStorage.setItem('tally_mob_accounts', JSON.stringify(accounts));
        syncCloud();
        cancelAcctEdit();
        render();
    });

    // Balance for a Cash/Bank account as of a given date (exclusive of the
    // cutoff itself) — i.e. the manual opening balance plus every
    // transaction from openingAsOf up to but not including `cutoff`.
    // Pass cutoff=null for "everything, no upper bound" (= accountBalance).
    // True if the given transaction type is a custom voucher type marked
    // "No" for Requires a Party — these behave like a Payment (cash-out)
    // for account balance purposes, since a no-party custom voucher in
    // this app always represents money leaving an account (e.g. Rent,
    // Transport, Bank Charges), never money coming in.
    function isCustomNoPartyType(type) {
        const vt = customVoucherTypes.find(v => v.id === type);
        return !!(vt && vt.requiresParty === 'no');
    }

    function accountBalanceAsOf(accId, cutoff) {
        const acc = accounts.find(a => a.id == accId);
        if (!acc) return 0;
        const asOf = acc.openingAsOf || '2000-01-01';
        let bal = acc.opening || 0;
        transactions.forEach(t => {
            if (t.date < asOf || (cutoff && t.date >= cutoff)) return;
            if (t.type === 'Journal') {
                // Debit increases the ledger's balance, Credit decreases it —
                // same convention as an account (Receipt=Debit=in, Payment=Credit=out).
                if (t.journalDebit && t.journalDebit.kind === 'account' && t.journalDebit.id == accId) bal += t.grandTotal;
                if (t.journalCredit && t.journalCredit.kind === 'account' && t.journalCredit.id == accId) bal -= t.grandTotal;
                return;
            }
            if (t.accountId == accId) {
                if (t.type === 'Receipt') bal += t.grandTotal;   // money in
                else if (t.type === 'Payment') bal -= t.grandTotal; // money out
                else if (isCustomNoPartyType(t.type)) bal -= t.grandTotal; // custom no-party types (e.g. Expense) are always cash-out
            }
        });
        return bal;
    }
    function accountBalance(accId) {
        return accountBalanceAsOf(accId, null);
    }

    // Net closing balance for a party as of a given date (exclusive) —
    // positive (Dr) means they owe us, negative (Cr) means we owe them.
    // Pass cutoff=null for "everything, no upper bound" (= partyBalance).
    // Same "opening + everything since openingAsOf" pattern as
    // accountBalanceAsOf, so Start New Financial Year (below) and the
    // per-Financial-Year ledger statement can both use it identically.
    function partyBalanceAsOf(partyId, cutoff) {
        const p = parties.find(x => x.id == partyId);
        if (!p) return 0;
        const asOf = p.openingAsOf || '2000-01-01';
        let bal = p.opening || 0;
        transactions.forEach(t => {
            if (t.date < asOf || (cutoff && t.date >= cutoff)) return;
            if (t.type === 'Journal') {
                if (t.journalDebit && t.journalDebit.kind === 'party' && t.journalDebit.id == partyId) bal += t.grandTotal;
                if (t.journalCredit && t.journalCredit.kind === 'party' && t.journalCredit.id == partyId) bal -= t.grandTotal;
                return;
            }
            if (t.partyId == partyId) {
                if (t.type === 'Sales') bal += t.grandTotal;
                else if (t.type === 'Receipt') bal -= t.grandTotal;
                else if (t.type === 'Purchase' || t.type === 'RawPurchase') bal -= t.grandTotal;
                else if (t.type === 'Payment') bal += t.grandTotal;
                else if (t.customVoucherTypeId && t.inMainBooks) {
                    // A custom voucher type can be configured to debit or
                    // credit the party it's raised against ("they owe you" /
                    // "you owe them"), and the ledger statement already shows
                    // it in exactly those columns — so the party's actual
                    // BALANCE has to move by the same amount, or the running
                    // total on the statement won't agree with the closing
                    // figure shown everywhere else. Off-book custom types
                    // (inMainBooks false) are deliberately skipped, same as
                    // Optional vouchers.
                    if (t.ledgerEffect === 'debit') bal += t.grandTotal;
                    else if (t.ledgerEffect === 'credit') bal -= t.grandTotal;
                }
            }
        });
        return bal;
    }
    function partyBalance(partyId) {
        return partyBalanceAsOf(partyId, null);
    }

    // ---- Trial Balance ----
    function renderTrialBalance() {
        // Default the carry-forward date to the next 1 April if the user
        // hasn't picked one yet, purely as a convenient starting point.
        const dateInput = document.getElementById('fyCarryForwardDate');
        if (!dateInput.value) {
            const today = new Date();
            let nextApril = today.getMonth() < 3 ? today.getFullYear() : today.getFullYear() + 1;
            dateInput.value = `${nextApril}-04-01`;
        }

        const rows = [];
        let totalDr = 0, totalCr = 0;

        parties.forEach(p => {
            const bal = partyBalance(p.id);
            if (Math.abs(bal) < 0.005) return;
            const group = ledgerGroups.find(g => g.id == p.groupId);
            rows.push({ name: p.name, group: group ? group.name : '-', dr: bal > 0 ? bal : 0, cr: bal < 0 ? -bal : 0 });
            if (bal > 0) totalDr += bal; else totalCr += -bal;
        });

        accounts.forEach(a => {
            const bal = accountBalance(a.id);
            if (Math.abs(bal) < 0.005) return;
            const group = ledgerGroups.find(g => g.id == a.groupId);
            rows.push({ name: `${a.name} (${a.type})`, group: group ? group.name : '-', dr: bal > 0 ? bal : 0, cr: bal < 0 ? -bal : 0 });
            if (bal > 0) totalDr += bal; else totalCr += -bal;
        });

        // Sales / Purchase / Raw Purchase Accounts — all-time taxable value
        // (the GST itself is booked separately, below, as Duties & Taxes).
        const salesTaxable = transactions.filter(t => t.type === 'Sales').reduce((s, t) => s + t.taxable, 0);
        if (salesTaxable > 0.005) { rows.push({ name: 'Sales Account', group: 'Income', dr: 0, cr: salesTaxable }); totalCr += salesTaxable; }

        const purchaseTaxable = transactions.filter(t => t.type === 'Purchase').reduce((s, t) => s + t.taxable, 0);
        if (purchaseTaxable > 0.005) { rows.push({ name: 'Purchase Account', group: 'Expenses', dr: purchaseTaxable, cr: 0 }); totalDr += purchaseTaxable; }

        const rawPurchaseTaxable = transactions.filter(t => t.type === 'RawPurchase').reduce((s, t) => s + t.taxable, 0);
        if (rawPurchaseTaxable > 0.005) { rows.push({ name: 'Raw Purchase Account', group: 'Expenses', dr: rawPurchaseTaxable, cr: 0 }); totalDr += rawPurchaseTaxable; }

        // Duties & Taxes — net GST (Output from Sales minus Input from
        // Purchase), same convention as the GST Liability report.
        const outputTax = transactions.filter(t => t.type === 'Sales').reduce((s, t) => s + t.totalTax, 0);
        const inputTax = transactions.filter(t => t.type === 'Purchase').reduce((s, t) => s + t.totalTax, 0);
        const netGst = outputTax - inputTax;
        if (netGst > 0.005) { rows.push({ name: 'Duties & Taxes (GST Payable)', group: 'Liabilities', dr: 0, cr: netGst }); totalCr += netGst; }
        else if (netGst < -0.005) { rows.push({ name: 'Duties & Taxes (GST Credit Carried Forward)', group: 'Assets', dr: -netGst, cr: 0 }); totalDr += -netGst; }

        rows.sort((a, b) => a.name.localeCompare(b.name));

        const body = document.getElementById('trialBalanceBody');
        if (rows.length === 0) {
            body.innerHTML = '<tr><td colspan="4" style="text-align:center; color:var(--text-muted);">No ledger balances yet.</td></tr>';
        } else {
            body.innerHTML = rows.map(r => `
                <tr>
                    <td>${escapeHtml(r.name)}</td>
                    <td style="color:var(--text-muted);">${escapeHtml(r.group)}</td>
                    <td style="color:var(--success);">${r.dr > 0 ? '\u20B9' + money(r.dr) : '-'}</td>
                    <td style="color:var(--danger);">${r.cr > 0 ? '\u20B9' + money(r.cr) : '-'}</td>
                </tr>
            `).join('');
        }

        document.getElementById('tbTotalDr').innerText = `\u20B9${totalDr.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
        document.getElementById('tbTotalCr').innerText = `\u20B9${totalCr.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
        const diff = totalDr - totalCr;
        const diffEl = document.getElementById('tbDifference');
        diffEl.innerText = `\u20B9${Math.abs(diff).toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
        diffEl.style.color = Math.abs(diff) < 0.01 ? 'var(--success)' : 'var(--danger)';
    }

    // Snapshots every party's, account's, and stock item's CURRENT closing
    // balance as their new Opening Balance/Opening Qty from the chosen date onward. Nothing is
    // deleted — every past voucher stays exactly as editable/deletable as
    // it always was; this only moves where the running-balance count
    // starts from, same as closing a financial year in any accounting
    // system.
    async function startNewFinancialYear() {
        if (!isAdmin() && !hasPermission('newFinancialYear')) return alert("Only an admin, or a user with 'Start a new financial year' turned on, can do this.");
        const asOfDate = document.getElementById('fyCarryForwardDate').value;
        if (!asOfDate) return alert("Please choose the date the new financial year starts on.");

        const confirmMsg = `This will set every party's and account's current closing balance, AND every stock item's current "In Stock" figure, as their new Opening Balance/Opening Qty, effective ${asOfDate}.\n\nPast vouchers are NOT deleted or locked — they stay fully visible and editable.\n\nProceed?`;
        if (!(await confirmAsync(confirmMsg))) return;

        parties.forEach(p => {
            p.opening = partyBalance(p.id);
            p.openingAsOf = asOfDate;
        });
        accounts.forEach(a => {
            a.opening = accountBalance(a.id);
            a.openingAsOf = asOfDate;
        });
        // Same rollover for stock: whatever's currently on the shelf becomes
        // each item's new Opening Qty, and openingAsOf moves forward so
        // netLedgerQtyByItem() stops counting anything before this date —
        // it's already folded into the new opening figure. recalcStockFromLedger()
        // then rebuilds item.qty from that new baseline before render() runs.
        stockItems.forEach(s => {
            s.openingQty = s.qty;
            s.openingAsOf = asOfDate;
        });
        recalcStockFromLedger();

        localStorage.setItem('tally_mob_parties', JSON.stringify(parties));
        localStorage.setItem('tally_mob_accounts', JSON.stringify(accounts));
        localStorage.setItem('tally_mob_stock', JSON.stringify(stockItems));
        syncCloud();

        render();
        renderTrialBalance();
        alert(`Done. Opening balances carried forward as of ${asOfDate}.`);
    }

    // ---- Invoice Number Gap Check ----
    // Every voucher number is produced by nextVoucherNo() as
    // SDS/<financial year>/<prefix>/<number>, and that counter climbs
    // by exactly 1 each time a voucher of that type+year is posted. On
    // top of that, deleting a voucher (see renumberSeriesAfterDelete())
    // shifts every later voucher in its own series down by one number,
    // so within one series (one FY + one prefix, e.g. SDS/25-26/INV) the
    // numbers actually in use should always run 1, 2, 3, ... with
    // nothing missing. A hole in that run at this point would mean a
    // voucher's number was edited/typed manually outside the normal
    // auto-numbering, or a very old voucher predates this renumbering
    // behaviour — either way, worth checking and documenting before an
    // audit rather than being found for the first time by a tax officer.
    // Maps a voucher-number prefix back to the voucher type it belongs to,
    // so a filler voucher is created as the right kind and shows up in the
    // right places.
    const GAP_PREFIX_TYPE = {
        INV: 'Sales', PUR: 'Purchase', RPUR: 'Purchase',
        PYMT: 'Payment', RCPT: 'Receipt', JRNL: 'Journal',
        DCHL: 'DeliveryNote', CHL: 'DeliveryNote'
    };

    // Fills every gap in a series with a zero-value voucher marked
    // "Cancelled". Nothing existing is touched — no renumbering, no
    // re-linking — so invoices already given out and payments already
    // recorded stay exactly as they are. The point is only that each
    // missing number has a written explanation if it's ever queried.
    async function fillGapsWithCancelled(fy, prefix, missingCsv) {
        const missing = String(missingCsv).split(',').map(n => parseInt(n, 10)).filter(n => n > 0);
        if (!missing.length) return;
        const type = GAP_PREFIX_TYPE[prefix] || 'Sales';
        const label = missing.map(n => String(n).padStart(4, '0')).join(', ');

        const ok = await confirmAsync(
            `Create ${missing.length} cancelled voucher${missing.length === 1 ? '' : 's'} in ` +
            `SDS/${fy}/${prefix} for the missing number${missing.length === 1 ? '' : 's'}:\n\n${label}\n\n` +
            `Each will be a zero-value ${type} voucher marked CANCELLED. Nothing already ` +
            `posted is changed or renumbered.`);
        if (!ok) return;

        // Date them within the right financial year rather than today, so a
        // 25-26 gap doesn't appear as a 26-27 voucher and create a new
        // out-of-order problem while fixing this one.
        const startYear = 2000 + parseInt(String(fy).split('-')[0], 10);
        const fyDate = `${startYear}-04-01`;

        missing.forEach(n => {
            transactions.push({
                id: newId(transactions),
                invNo: `SDS/${fy}/${prefix}/${String(n).padStart(4, '0')}`,
                date: fyDate,
                type: type,
                cancelled: true,
                taxType: 'EXEMPT',
                partyId: null,
                partyName: 'CANCELLED — number not used',
                items: [],
                taxable: 0,
                totalTax: 0,
                grandTotal: 0,
                narration: 'Cancelled: this number was generated by the system but no voucher was issued against it.'
            });
        });

        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        syncCloud();
        logAudit('Created', { invNo: `${missing.length} cancelled voucher(s)`, type: type, grandTotal: 0 },
                 `Filled gaps in SDS/${fy}/${prefix}: ${label}`);
        renderInvoiceGapCheck();
        render();
        alert(`${missing.length} cancelled voucher${missing.length === 1 ? '' : 's'} created. This series now has no gaps.`);
    }

    function renderInvoiceGapCheck() {
        const seriesMap = {};   // "FY/PREFIX" -> { fy, prefix, numbers: { n: [txns] } }
        const unparsed = [];

        transactions.forEach(t => {
            const m = /^SDS\/([^/]+)\/([^/]+)\/(\d+)$/.exec(t.invNo || '');
            if (!m) { unparsed.push(t); return; }
            const fy = m[1], prefix = m[2], num = parseInt(m[3], 10);
            const key = fy + '/' + prefix;
            if (!seriesMap[key]) seriesMap[key] = { fy, prefix, numbers: {} };
            (seriesMap[key].numbers[num] = seriesMap[key].numbers[num] || []).push(t);
        });

        const seriesKeys = Object.keys(seriesMap).sort((a, b) => {
            const [fyA, pfxA] = a.split('/');
            const [fyB, pfxB] = b.split('/');
            if (fyA !== fyB) return fyB.localeCompare(fyA); // newest financial year first
            return pfxA.localeCompare(pfxB);
        });

        let totalMissing = 0, seriesWithGaps = 0;
        const duplicateGroups = []; // { fy, prefix, num, count }

        const rowsHtml = seriesKeys.map(key => {
            const s = seriesMap[key];
            const nums = Object.keys(s.numbers).map(Number).sort((a, b) => a - b);
            const min = nums[0], max = nums[nums.length - 1];

            const missing = [];
            for (let i = 1; i <= max; i++) {
                if (!s.numbers[i]) missing.push(i);
            }
            if (missing.length) { totalMissing += missing.length; seriesWithGaps++; }

            Object.keys(s.numbers).forEach(numStr => {
                if (s.numbers[numStr].length > 1) {
                    duplicateGroups.push({ fy: s.fy, prefix: s.prefix, num: Number(numStr), count: s.numbers[numStr].length });
                }
            });

            const seriesLabel = `SDS/${s.fy}/${s.prefix}`;
            const missingLabel = missing.length === 0
                ? '&mdash;'
                : missing.slice(0, 12).map(n => String(n).padStart(4, '0')).join(', ')
                    + (missing.length > 12 ? ` &hellip; +${missing.length - 12} more` : '');
            const statusHtml = missing.length === 0
                ? '<span style="color:var(--success); font-weight:600;">&#10003; No gaps</span>'
                : `<span style="color:var(--danger); font-weight:600;">&#9888; ${missing.length} missing</span>`;

            return `<tr>
                <td><strong>${escapeHtml(seriesLabel)}</strong></td>
                <td>${nums.length}</td>
                <td>${String(min).padStart(4, '0')} &ndash; ${String(max).padStart(4, '0')}</td>
                <td>${missingLabel}</td>
                <td>${statusHtml}${missing.length ? `<div style="margin-top:6px;"><button type="button" class="btn-inline" style="width:auto; padding:4px 10px; font-size:0.72rem;" onclick="fillGapsWithCancelled('${escapeHtml(s.fy)}','${escapeHtml(s.prefix)}','${missing.join(',')}')">Fill with cancelled</button></div>` : ''}</td>
            </tr>`;
        }).join('');

        document.getElementById('invoiceGapBody').innerHTML = rowsHtml ||
            '<tr><td colspan="5" style="text-align:center; color:var(--text-muted);">No vouchers posted yet.</td></tr>';

        let summaryHtml = totalMissing > 0
            ? `<div style="background: rgba(192,57,43,0.12); border:1px solid var(--danger); border-radius: var(--radius-sm); padding:12px 14px; margin-bottom:10px; color:var(--danger); font-size:0.85rem;">
                &#9888; ${totalMissing} invoice number${totalMissing === 1 ? '' : 's'} missing, across ${seriesWithGaps} series. Usually means a voucher was deleted after it was numbered &mdash; if you can't account for a number below, it's worth a note (or a replacement/cancelled voucher) so it's explained if this ever gets checked.
            </div>`
            : `<div style="background: rgba(27,95,168,0.10); border:1px solid var(--success); border-radius: var(--radius-sm); padding:12px 14px; margin-bottom:10px; color:var(--success); font-size:0.85rem;">
                &#10003; No gaps found in any voucher series.
            </div>`;
        if (duplicateGroups.length > 0) {
            const items = duplicateGroups.map(g => {
                const label = `SDS/${g.fy}/${g.prefix}/${String(g.num).padStart(4, '0')}`;
                return `<div style="display:flex; align-items:center; justify-content:space-between; gap:10px; padding:4px 0;">
                    <span>${escapeHtml(label)} (used ${g.count}\u00d7)</span>
                    <button onclick="event.stopPropagation(); resolveDuplicateInvoiceNumber('${escapeHtml(g.fy)}','${escapeHtml(g.prefix)}',${g.num})" style="width:auto; padding:5px 12px; font-size:0.75rem; background:var(--warning); border-color:rgba(255,255,255,0.3);">Fix numbering</button>
                </div>`;
            }).join('');
            summaryHtml += `<div style="background: rgba(200,127,43,0.12); border:1px solid var(--warning); border-radius: var(--radius-sm); padding:12px 14px; color:var(--warning); font-size:0.85rem;">
                &#9888; Duplicate invoice number${duplicateGroups.length === 1 ? '' : 's'} (same number used more than once). The older voucher keeps its number; "Fix numbering" moves the newer one(s) to the next free number in that series and updates any receipt/payment referencing it.
                <div style="margin-top:8px;">${items}</div>
            </div>`;
        }
        document.getElementById('invoiceGapSummary').innerHTML = summaryHtml;

        const unparsedEl = document.getElementById('invoiceGapUnparsed');
        if (unparsed.length > 0) {
            const sample = unparsed.slice(0, 5).map(t => escapeHtml(t.invNo || '(blank)')).join(', ');
            unparsedEl.innerHTML = `${unparsed.length} voucher${unparsed.length === 1 ? '' : 's'} not in the SDS/&lt;year&gt;/&lt;prefix&gt;/&lt;number&gt; format this check expects, so excluded from the analysis above: ${sample}${unparsed.length > 5 ? `, &hellip; +${unparsed.length - 5} more` : ''}.`;
        } else {
            unparsedEl.innerHTML = '';
        }
    }

    // ---- Manage Staff Access (admin-only) ----
    function renderManageStaff() {
        const body = document.getElementById('manageStaffBody');
        const emails = Object.keys(userRoles);
        if (emails.length === 0) {
            body.innerHTML = '<tr><td colspan="3" style="text-align:center; color:var(--text-muted);">No accounts yet.</td></tr>';
            return;
        }
        body.innerHTML = emails.sort().map(email => {
            const entry = userRoles[email];
            const isAdminRole = entry === 'admin';
            const isMe = email === currentUserEmail();
            return `
                <tr>
                    <td>${escapeHtml(email)}${isMe ? ' <span style="color:var(--text-muted); font-size:0.78rem;">(you)</span>' : ''}</td>
                    <td><strong style="color:${isAdminRole ? 'var(--success)' : 'var(--text-main)'};">${isAdminRole ? 'Admin' : 'User'}</strong></td>
                    <td style="display:flex; gap:6px; flex-wrap:wrap;">
                        ${!isAdminRole ? `<button onclick="openUserPermissionsModal('${email}')" style="padding:4px 10px; font-size:0.75rem; width:auto;">Permissions</button>` : ''}
                        <button onclick="toggleStaffRole('${email}')" style="padding:4px 10px; font-size:0.75rem; width:auto;">Make ${isAdminRole ? 'User' : 'Admin'}</button>
                        ${!isMe ? `<button onclick="removeStaffRole('${email}')" class="btn-danger" style="padding:4px 10px; font-size:0.75rem; width:auto;">Remove</button>` : ''}
                    </td>
                </tr>
            `;
        }).join('');
    }

    function setStaffRole() {
        const email = document.getElementById('newStaffEmail').value.trim().toLowerCase();
        const role = document.getElementById('newStaffRole').value;
        if (!email) return alert("Enter the user's email.");
        // Admin stays a plain string, unchanged. A brand-new User starts
        // with every individual permission OFF — an admin turns on
        // specifically what that person needs via the Permissions button.
        userRoles[email] = (role === 'admin') ? 'admin' : blankPermissions();
        localStorage.setItem('tally_mob_userroles', JSON.stringify(userRoles));
        syncCloud();
        document.getElementById('newStaffEmail').value = '';
        renderManageStaff();
    }

    function toggleStaffRole(email) {
        if (email === currentUserEmail()) return alert("You can't change your own role — ask another admin to do it.");
        const isCurrentlyAdmin = userRoles[email] === 'admin';
        // Switching Admin -> User starts them with everything off (same as
        // a brand-new User) rather than guessing what they should keep.
        // Switching User -> Admin simply grants full authority, as before.
        userRoles[email] = isCurrentlyAdmin ? blankPermissions() : 'admin';
        localStorage.setItem('tally_mob_userroles', JSON.stringify(userRoles));
        syncCloud();
        renderManageStaff();
    }

    async function removeStaffRole(email) {
        if (email === currentUserEmail()) return alert("You can't remove your own access this way.");
        if (!(await confirmAsync(`Remove ${email}'s access role? They will default back to a User with everything off if they sign in again (their Firebase login itself is unaffected — remove that separately in the Firebase Console if needed).`))) return;
        delete userRoles[email];
        localStorage.setItem('tally_mob_userroles', JSON.stringify(userRoles));
        syncCloud();
        renderManageStaff();
    }

    // ---- Per-user permission toggles ----
    let permModalEmail = null;

    function openUserPermissionsModal(email) {
        permModalEmail = email;
        document.getElementById('permUserEmail').textContent = email;
        const entry = userRoles[email];
        // Normalize: an old plain 'staff' string, or a missing entry,
        // starts the toggle list from all-off rather than crashing.
        const perms = (entry && typeof entry === 'object') ? entry : blankPermissions();

        const list = document.getElementById('permUserToggleList');
        list.innerHTML = PERMISSION_DEFS.map(p => `
            <label style="display:flex; align-items:center; gap:10px; padding:8px 4px; border-bottom:1px solid var(--border); cursor:pointer; font-weight:normal;">
                <input type="checkbox" data-perm-key="${p.key}" ${perms[p.key] ? 'checked' : ''} style="width:18px; height:18px; flex-shrink:0;">
                <span>${p.label}</span>
            </label>
        `).join('');

        document.getElementById('userPermissionsModal').style.display = 'flex';
    }

    function closeUserPermissionsModal() {
        document.getElementById('userPermissionsModal').style.display = 'none';
        permModalEmail = null;
    }

    function saveUserPermissions() {
        if (!permModalEmail) return;
        const perms = blankPermissions();
        document.querySelectorAll('#permUserToggleList input[data-perm-key]').forEach(cb => {
            perms[cb.dataset.permKey] = cb.checked;
        });
        userRoles[permModalEmail] = perms;
        localStorage.setItem('tally_mob_userroles', JSON.stringify(userRoles));
        syncCloud();
        closeUserPermissionsModal();
        renderManageStaff();
        alert('Permissions saved.');
    }

    // Updates the parts of the UI that depend on role — called after
    // login and whenever userRoles/render refreshes. The real
    // enforcement lives in the gated functions themselves (deleteX(),
    // startNewFinancialYear(), etc.) — this just keeps the buttons a
    // staff account sees in line with what they're actually allowed to do.
    function applyRolePermissions() {
        const admin = isAdmin();
        const roleBadge = document.getElementById('roleBadge');
        if (roleBadge) {
            roleBadge.style.display = 'inline-block';
            roleBadge.textContent = admin ? 'Admin' : 'User';
        }
        const staffTile = document.getElementById('manageStaffTile');
        if (staffTile) staffTile.style.display = (admin || hasPermission('manageUsers')) ? '' : 'none';
    }

    function editAccount(accId) {
        const acc = accounts.find(a => a.id == accId);
        if (!acc) return;
        document.getElementById('acctEditId').value = acc.id;
        document.getElementById('acctName').value = acc.name;
        document.getElementById('acctType').value = acc.type;
        document.getElementById('acctGroup').value = acc.groupId || '';
        document.getElementById('acctOpening').value = acc.opening;
        document.getElementById('acctOpeningAsOf').value = acc.openingAsOf || '2000-01-01';
        document.getElementById('acctPanelTitle').innerText = 'Edit Account';
        document.getElementById('acctSubmitBtn').innerText = 'Save Changes';
        document.getElementById('acctCancelBtn').style.display = 'block';
        openPanel('panelAccounts');
    }

    function cancelAcctEdit() {
        document.getElementById('accountForm').reset();
        document.getElementById('acctEditId').value = '';
        document.getElementById('acctGroupQuickAdd').classList.remove('active');
        document.getElementById('acctGroupQuickInput').value = '';
        document.getElementById('acctPanelTitle').innerText = 'Cash / Bank Accounts';
        document.getElementById('acctSubmitBtn').innerText = 'Create Account';
        document.getElementById('acctCancelBtn').style.display = 'none';
    }

    async function deleteAccount(accId) {
        if (!isAdmin() && !hasPermission('deleteAccount')) return alert("Only an admin, or a user with 'Delete a cash/bank account' turned on, can delete an account.");
        // Same Journal blind spot as deleteParty above — journals link to an
        // account through journalDebit/journalCredit rather than accountId.
        const used = transactions.some(t =>
            t.accountId == accId
            || (t.journalDebit && t.journalDebit.kind === 'account' && t.journalDebit.id == accId)
            || (t.journalCredit && t.journalCredit.kind === 'account' && t.journalCredit.id == accId)
        );
        if (used) return alert("Cannot delete an account that has transactions linked to it.");
        const acc = accounts.find(a => a.id == accId);
        if (acc && await confirmAsync(`Delete account "${acc.name}"?`)) {
            accounts = accounts.filter(a => a.id != accId);
            localStorage.setItem('tally_mob_accounts', JSON.stringify(accounts));
            syncCloud();
            render();
        }
    }

    // ---- Ledger Groups (Tally-style "Under Group" for ledgers/accounts) ----
    document.getElementById('ledgerGroupForm').addEventListener('submit', (e) => {
        e.preventDefault();
        const name = document.getElementById('ledgerGroupName').value.trim();
        const nature = document.getElementById('ledgerGroupNature').value;
        const editId = document.getElementById('ledgerGroupEditId').value;
        if (editId) {
            const g = ledgerGroups.find(l => l.id == editId);
            if (g) { g.name = name; g.nature = nature; }
        } else {
            ledgerGroups.push({ id: newId(ledgerGroups), name, nature });
        }
        localStorage.setItem('tally_mob_ledgergroups', JSON.stringify(ledgerGroups));
        syncCloud();
        cancelLedgerGroupEdit();
        render();
    });

    function editLedgerGroup(groupId) {
        const g = ledgerGroups.find(l => l.id == groupId);
        if (!g) return;
        document.getElementById('ledgerGroupEditId').value = g.id;
        document.getElementById('ledgerGroupName').value = g.name;
        document.getElementById('ledgerGroupNature').value = g.nature || 'Assets';
        document.getElementById('ledgerGroupPanelTitle').innerText = 'Edit Ledger Group';
        document.getElementById('ledgerGroupSubmitBtn').innerText = 'Save Changes';
        document.getElementById('ledgerGroupCancelBtn').style.display = 'block';
        openPanel('panelLedgerGroup');
    }

    function cancelLedgerGroupEdit() {
        document.getElementById('ledgerGroupForm').reset();
        document.getElementById('ledgerGroupEditId').value = '';
        document.getElementById('ledgerGroupPanelTitle').innerText = 'Ledger Groups';
        document.getElementById('ledgerGroupSubmitBtn').innerText = 'Create Ledger Group';
        document.getElementById('ledgerGroupCancelBtn').style.display = 'none';
    }

    async function deleteLedgerGroup(groupId) {
        if (!isAdmin() && !hasPermission('deleteGroup')) return alert("Only an admin, or a user with 'Delete a ledger/stock group' turned on, can delete a group.");
        const used = accounts.some(a => a.groupId == groupId) || parties.some(p => p.groupId == groupId);
        if (used) return alert("Cannot delete a group that has ledgers in it. Move those ledgers to another group first.");
        const g = ledgerGroups.find(l => l.id == groupId);
        if (g && await confirmAsync(`Delete ledger group "${g.name}"?`)) {
            ledgerGroups = ledgerGroups.filter(l => l.id != groupId);
            localStorage.setItem('tally_mob_ledgergroups', JSON.stringify(ledgerGroups));
            syncCloud();
            render();
        }
    }

    // Create a Ledger Group on the fly from inside the Account form, Tally-style.
    function quickAddLedgerGroup() {
        const input = document.getElementById('acctGroupQuickInput');
        const name = input.value.trim();
        if (!name) return alert("Enter a group name first.");
        const nature = document.getElementById('acctGroupQuickNature').value;
        const newGroup = { id: newId(ledgerGroups), name, nature };
        ledgerGroups.push(newGroup);
        localStorage.setItem('tally_mob_ledgergroups', JSON.stringify(ledgerGroups));
        syncCloud();
        populateGroupDropdowns();
        document.getElementById('acctGroup').value = newGroup.id;
        input.value = '';
        document.getElementById('acctGroupQuickAdd').classList.remove('active');
        renderGroupTables();
    }
  
    // Weight of one pack in kg, for bag-type items: the item's own Pack weight,
    // else a weight written in its name ("MTU-1001 20KG LVS" -> 20). 0 = not a pack item.
    function itemPackKg(item) {
        if (!item || !/^(bag|pkt|pcs|box)$/i.test(item.uom || '')) return 0;
        if (item.packKg > 0) return item.packKg;
        const m = /(\d+(?:\.\d+)?)\s*kgs?\b/i.exec(item.name || '');
        return m ? parseFloat(m[1]) : 0;
    }
    function updateQtlRow() {
        const item = stockItems.find(s => s.id == document.getElementById('vItem').value);
        const kg = itemPackKg(item);
        document.getElementById('vQtlRow').style.display = kg ? 'flex' : 'none';
        document.getElementById('vQtl').value = '';
        document.getElementById('vQtlHint').textContent = '';
        if (kg) onVQtyInput();
    }
    function onVQtyInput() {
        const kg = itemPackKg(stockItems.find(s => s.id == document.getElementById('vItem').value));
        if (!kg) return;
        const q = parseFloat(document.getElementById('vQty').value) || 0;
        document.getElementById('vQtl').value = q ? Math.round(q * kg) / 100 : '';
        document.getElementById('vQtlHint').textContent = `1 ${stockItems.find(s => s.id == document.getElementById('vItem').value).uom} = ${kg} kg`;
    }
    function onVQtlInput() {
        const item = stockItems.find(s => s.id == document.getElementById('vItem').value);
        const kg = itemPackKg(item);
        if (!kg) return;
        const qtl = parseFloat(document.getElementById('vQtl').value) || 0;
        const packs = qtl * 100 / kg, whole = Math.abs(packs - Math.round(packs)) < 0.005;
        document.getElementById('vQty').value = qtl ? Math.round(packs * 100) / 100 : '';
        const hint = document.getElementById('vQtlHint');
        hint.textContent = whole ? `= ${Math.round(packs)} ${item.uom} of ${kg} kg` : `= ${Math.round(packs * 100) / 100} ${item.uom} \u2014 not a whole number of packs`;
        hint.style.color = whole ? 'var(--text-muted)' : 'var(--danger)';
    }

    function autoFillItem() {  
        const id = document.getElementById('vItem').value;  
        const item = stockItems.find(s => s.id == id);
        updateQtlRow();
        if (!item) { document.getElementById('vRate').value = ''; return; }

        // Prefer the rate this exact party paid/was charged for this exact
        // item last time (same voucher type — Sales and Purchase rates
        // differ), since prices often repeat. Falls back to the item's
        // master rate if there's no history yet with this party.
        const partyId = document.getElementById('vParty').value;
        const voucherType = document.getElementById('vType').value;
        let lastRate = null;

        if (partyId) {
            const history = transactions
                .filter(t => t.type === voucherType && t.partyId == partyId && Array.isArray(t.items))
                .sort((a, b) => b.id - a.id);
            for (const t of history) {
                const line = t.items.find(it => it.itemId == id);
                if (line) { lastRate = line.inclRate; break; }
            }
        }

        document.getElementById('vRate').value = (lastRate !== null) ? lastRate : item.rate;
    }  

    // -------------------------------------------------------------
    // Item search combobox for voucher entry — same type-to-search
    // pattern as the party field above. #vItem (hidden) still holds
    // the selected item id, so autoFillItem()/addItemToVoucher() keep
    // working unchanged.
    // -------------------------------------------------------------
    let vItemFiltered = [];
    let vItemActiveIndex = -1;

    function filterItemDropdown() {
        document.getElementById('vItem').value = '';

        const q = document.getElementById('vItemSearch').value.trim().toLowerCase();
        const listEl = document.getElementById('vItemList');

        vItemFiltered = stockItems.filter(s => !q || s.name.toLowerCase().includes(q));
        vItemActiveIndex = -1;

        if (vItemFiltered.length === 0) {
            listEl.innerHTML = '<div class="party-ac-empty">No matching item</div>';
        } else {
            listEl.innerHTML = vItemFiltered.map((s, idx) => `
                <div class="party-ac-item" data-idx="${idx}" onclick="selectItemFromList(${idx})">
                    ${escapeHtml(s.name)} <span style="color:var(--text-muted); font-size:0.8em;">(${escapeHtml(s.uom || '')})</span>
                </div>
            `).join('');
        }
        listEl.style.display = 'block';
    }

    function selectItemFromList(idx) {
        const s = vItemFiltered[idx];
        if (!s) return;
        document.getElementById('vItem').value = s.id;
        document.getElementById('vItemSearch').value = s.name;
        document.getElementById('vItemList').style.display = 'none';
        autoFillItem();
    }

    function handleItemKeydown(e) {
        const listEl = document.getElementById('vItemList');
        if (listEl.style.display === 'none') return;
        const items = listEl.querySelectorAll('.party-ac-item');

        if (e.key === 'ArrowDown') {
            e.preventDefault();
            vItemActiveIndex = Math.min(vItemActiveIndex + 1, items.length - 1);
            items.forEach((el, i) => el.classList.toggle('active', i === vItemActiveIndex));
            if (items[vItemActiveIndex]) items[vItemActiveIndex].scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            vItemActiveIndex = Math.max(vItemActiveIndex - 1, 0);
            items.forEach((el, i) => el.classList.toggle('active', i === vItemActiveIndex));
            if (items[vItemActiveIndex]) items[vItemActiveIndex].scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'Enter') {
            e.preventDefault();
            if (vItemActiveIndex >= 0 && vItemFiltered[vItemActiveIndex]) {
                selectItemFromList(vItemActiveIndex);
            } else if (vItemFiltered.length === 1) {
                selectItemFromList(0);
            }
        } else if (e.key === 'Escape') {
            listEl.style.display = 'none';
        }
    }

    // Close the item dropdown when tapping/clicking outside it.
    document.addEventListener('click', function(e) {
        const input = document.getElementById('vItemSearch');
        const list = document.getElementById('vItemList');
        if (!input || !list) return;
        if (list.style.display === 'none') return;
        if (e.target === input || input.contains(e.target) || list.contains(e.target)) return;
        list.style.display = 'none';
    });

    // Calculate inclusive GST
    function calculateInclusiveTax(inclRate, qty, gstRate) {
        const lineTotal = inclRate * qty;
        const taxable = lineTotal / (1 + (gstRate / 100));
        const taxAmount = lineTotal - taxable;
        return { lineTotal, taxable, taxAmount };
    }

    // Mode-aware line maths.
    //   INCL: normal case — the rate already contains GST at the item's rate,
    //         so tax is backed out of it (CGST+SGST or IGST as chosen).
    //   EXEMPT: no GST is charged at all, regardless of the item's configured
    //           GST rate. The rate entered is simply the price — no tax split.
    function calculateLine(rate, qty, gstRate, mode) {
        if (mode === 'EXEMPT') {
            const lineTotal = rate * qty;
            return { taxable: lineTotal, taxAmount: 0, lineTotal };
        }
        return calculateInclusiveTax(rate, qty, gstRate);
    }

    // The Tax Type dropdown carries three options: INTRA (CGST+SGST), INTER
    // (IGST), and EXEMPT (no GST charged on this voucher at all, overriding
    // the item's normal GST rate).
    function currentRateMode() {
        const el = document.getElementById('vTaxType');
        return (el && el.value === 'EXEMPT') ? 'EXEMPT' : 'INCL';
    }

    // Keep the wording honest about which mode is active.
    function onRateModeChange() {
        const exempt = (currentRateMode() === 'EXEMPT');
        const lbl = document.getElementById('vRateLabel');
        const title = document.getElementById('itemBuilderTitle');
        const head = document.getElementById('tempRateHead');
        if (lbl) lbl.innerHTML = exempt ? 'Rate/Unit (\u20B9, Nil GST)' : 'Rate/Unit (\u20B9 Incl. GST)';
        if (title) title.innerText = exempt ? 'Add Line Item (Nil GST)' : 'Add Line Item (Inclusive Rates)';
        if (head) head.innerText = exempt ? 'Rate (Nil GST)' : 'Incl. Rate';
        renderTempItems();
    }


    function addItemToVoucher() {
        const itemId = document.getElementById('vItem').value;
        const qty = parseFloat(document.getElementById('vQty').value);
        const rate = parseFloat(document.getElementById('vRate').value);

        if (!itemId) return alert("Select an item.");
        if (isNaN(qty) || qty <= 0) return alert("Enter valid quantity.");
        if (isNaN(rate) || rate < 0) return alert("Enter valid rate.");

        const item = stockItems.find(s => s.id == itemId);

        currentVoucherItems.push({
            itemId: item.id,
            name: item.name,
            hsn: item.hsn,
            uom: item.uom,
            qty: qty,
            inclRate: rate,
            gstRate: item.gstRate,
            // Snapshot of the item's master rate AT THE MOMENT of this sale —
            // used only by the GST filing report, and captured once, here,
            // rather than looked up later. If the item's rate in Masters is
            // ever changed afterwards, this sale must keep reporting against
            // the rate that was actually true on the day it happened; a
            // filed return can't retroactively change.
            masterRateAtSale: item.rate
        });

        document.getElementById('vItem').value = '';
        document.getElementById('vItemSearch').value = '';
        document.getElementById('vQty').value = '1';
        document.getElementById('vRate').value = '';
        updateQtlRow();
        renderTempItems();
    }

    function removeTempItem(index) {
        currentVoucherItems.splice(index, 1);
        renderTempItems();
    }

    function renderTempItems() {
        const tableBody = document.getElementById('vItemsTable');
        const taxType = document.getElementById('vTaxType').value;
        tableBody.innerHTML = '';

        if (currentVoucherItems.length === 0) {
            tableBody.innerHTML = '<tr><td colspan="7" style="text-align:center; color:var(--text-muted);">No items added yet</td></tr>';
            document.getElementById('lblTaxable').innerText = '\u20B90.00';
            document.getElementById('lblTax').innerText = '\u20B90.00';
            document.getElementById('lblTotal').innerText = '\u20B90.00';
            return;
        }

        let totTaxable = 0, totTax = 0, totGrand = 0;

        currentVoucherItems.forEach((it, idx) => {
            const taxDetails = calculateLine(it.inclRate, it.qty, it.gstRate, currentRateMode());
            totTaxable += taxDetails.taxable;
            totTax += taxDetails.taxAmount;
            totGrand += taxDetails.lineTotal;

            tableBody.insertAdjacentHTML('beforeend', `
                <tr>
                    <td>${escapeHtml(it.name)}</td>
                    <td>${it.qty} ${escapeHtml(it.uom)}${itemPackKg(stockItems.find(s => s.id == it.itemId)) ? `<div style="font-size:0.72rem; color:var(--text-muted);">${Math.round(it.qty * itemPackKg(stockItems.find(s => s.id == it.itemId))) / 100} Qtl</div>` : ''}</td>
                    <td>\u20B9${money(it.inclRate)}</td>
                    <td>\u20B9${taxDetails.taxable.toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>
                    <td>\u20B9${taxDetails.taxAmount.toLocaleString('en-IN', {minimumFractionDigits: 2})} (${it.gstRate}%)</td>
                    <td>\u20B9${taxDetails.lineTotal.toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>
                    <td><button onclick="removeTempItem(${idx})" class="btn-danger" style="padding:2px 6px; font-size:0.75rem;">X</button></td>
                </tr>
            `);
        });

        document.getElementById('lblTaxable').innerText = `\u20B9${totTaxable.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
        document.getElementById('lblTax').innerText = `\u20B9${totTax.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
        document.getElementById('lblTotal').innerText = `\u20B9${totGrand.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
    }

    // ---- Transport paid by us on a purchase ----
    // Posted as its own expense voucher (cash/bank goes out). It is never added
    // to the bill, the supplier's balance, GST, or the stock cost; the link
    // (linkedPurchaseId) is only so the purchase can show what it cost to bring in.
    function ensureTransportType() {
        let vt = customVoucherTypes.find(v => v.autoTransport);
        if (vt) {
            // Posting needs these exact settings; put them back if someone edited the type.
            if (vt.requiresParty !== 'no' || vt.stockEffect !== 'none' || vt.ledgerEffect !== 'none' || vt.usesCategory !== 'no') {
                Object.assign(vt, { requiresParty: 'no', stockEffect: 'none', ledgerEffect: 'none', usesCategory: 'no', gst: 'no' });
                localStorage.setItem('tally_mob_vouchertypes', JSON.stringify(customVoucherTypes));
            }
            return vt;
        }
        let id = 'CT_Transport_Expense';
        while (customVoucherTypes.some(v => v.id === id)) id += '_2';
        vt = { id, name: 'Transport Expense', stockEffect: 'none', gst: 'no', ledgerEffect: 'none',
               requiresParty: 'no', usesCategory: 'no', prefix: 'TRN', inMainBooks: 'yes', autoTransport: true };
        customVoucherTypes.push(vt);
        localStorage.setItem('tally_mob_vouchertypes', JSON.stringify(customVoucherTypes));
        if (typeof populateCustomVoucherTypeOptions === 'function') populateCustomVoucherTypeOptions();
        return vt;
    }

    function transportOf(purchaseId) {
        return transactions.filter(t => t.linkedPurchaseId == purchaseId)
            .reduce((a, t) => a + (Number(t.grandTotal) || 0), 0);
    }

    function postTransportExpense(purchase, amount, accId) {
        const vt = ensureTransportType();
        const acc = accounts.find(a => a.id == accId);
        const t = {
            id: newId(transactions),
            invNo: nextVoucherNo('custom_' + vt.id, vt.prefix, null, purchase.date),
            date: purchase.date,
            type: vt.id,
            accountId: acc.id, accountName: acc.name,
            refInvoiceId: null, refInvoiceNo: '',
            narration: 'Transport for ' + purchase.invNo + (purchase.partyName ? ' (' + purchase.partyName + ')' : ''),
            partyId: null, partyName: vt.name,
            items: [], taxable: 0, totalTax: 0, grandTotal: amount,
            customVoucherTypeId: vt.id, customVoucherTypeName: vt.name, inMainBooks: true, subLedger: '',
            linkedPurchaseId: purchase.id, linkedPurchaseNo: purchase.invNo
        };
        transactions.push(t);
        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        syncCloud();
        logAudit('Created', t, 'Transport for ' + purchase.invNo);
        return t;
    }

    function fillTransportAccounts(selId) {
        const sel = document.getElementById(selId);
        if (!sel) return;
        const keep = sel.value;
        const opts = accounts.filter(a => a.type === 'Cash' || a.type === 'Bank');
        sel.innerHTML = opts.map(a => `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('');
        if (keep && opts.some(a => a.id == keep)) sel.value = keep;
        else { const p = opts.find(a => a.type === 'Cash'); if (p) sel.value = p.id; }
    }

    // Reads and checks a transport box before anything is posted. Returns
    // {amt, acc} (amt 0 = none) or null after showing a message.
    function readTransport(amtId, accId) {
        const amt = Math.round((parseFloat(document.getElementById(amtId).value) || 0) * 100) / 100;
        if (amt < 0) { alert('Transport amount cannot be negative.'); return null; }
        const acc = document.getElementById(accId).value;
        if (amt > 0 && !acc) { alert('Choose the Cash/Bank account the transport was paid from.'); return null; }
        return { amt, acc };
    }

    // Shows the settle-on-post block only where paying immediately makes
    // sense — a plain Sales or Purchase invoice. Payment/Receipt vouchers
    // ARE the payment, Journals move money between ledgers, and Delivery
    // Notes / Optional vouchers never carry a real payable balance.
    function refreshSettleBlock() {
        const wrap = document.getElementById('vSettleWrap');
        if (!wrap) return;
        const type = document.getElementById('vType').value;
        const eligible = (type === 'Sales' || type === 'Purchase' || type === 'RawPurchase');
        wrap.style.display = eligible ? '' : 'none';
        const trWrap = document.getElementById('vTransportWrap');
        if (trWrap) {
            const showTr = (type === 'Purchase' || type === 'RawPurchase');
            trWrap.style.display = showTr ? '' : 'none';
            if (showTr) fillTransportAccounts('vTransportAcc'); else document.getElementById('vTransportAmt').value = '';
        }
        if (!eligible) {
            document.getElementById('vSettleMode').value = 'none';
            toggleSettleFields();
            return;
        }
        // Cash/Bank accounts to receive into, defaulting to CASH SALE where
        // it exists since that's the usual counter case.
        const sel = document.getElementById('vSettleAccount');
        const keep = sel.value;
        const opts = accounts.filter(a => a.type === 'Cash' || a.type === 'Bank');
        sel.innerHTML = opts.map(a =>
            `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('');
        if (keep && opts.some(a => a.id == keep)) {
            sel.value = keep;
        } else {
            const preferred = opts.find(a => (a.name || '').toUpperCase() === 'CASH SALE')
                           || opts.find(a => a.type === 'Cash');
            if (preferred) sel.value = preferred.id;
        }
        toggleSettleFields();
    }

    function toggleSettleFields() {
        const mode = (document.getElementById('vSettleMode') || {}).value || 'none';
        const amt = document.getElementById('vSettleAmount');
        const acc = document.getElementById('vSettleAccount');
        const hint = document.getElementById('vSettleHint');
        if (!amt) return;
        amt.style.display = (mode === 'part') ? '' : 'none';
        acc.style.display = (mode === 'none') ? 'none' : '';
        if (mode === 'none') {
            hint.style.display = 'none';
        } else {
            const type = document.getElementById('vType').value;
            const kind = (type === 'Sales') ? 'Receipt' : 'Payment';
            hint.style.display = 'block';
            hint.innerText = `A ${kind} voucher will be posted automatically and linked against this invoice.`;
        }
    }

    // Labels for the coloured banner. Money-in and money-out are spelled
    // out rather than left to the colour alone, since colour on its own
    // isn't much help to anyone who can't distinguish red from green.
    const VTYPE_BANNER = {
        Sales:            'SALES INVOICE  \u00b7  stock out, money due in',
        Purchase:         'PURCHASE  \u00b7  stock in, money owed out',
        RawPurchase:      'RAW PURCHASE  \u00b7  raw seed in',
        Receipt:          'RECEIPT  \u00b7  MONEY IN',
        Payment:          'PAYMENT  \u00b7  MONEY OUT',
        Journal:          'JOURNAL  \u00b7  adjustment between ledgers',
        DeliveryNote:     'DELIVERY NOTE  \u00b7  dispatch only, not a bill',
        OptionalSales:    'OPTIONAL SALE  \u00b7  not in main books',
        OptionalPurchase: 'OPTIONAL PURCHASE  \u00b7  not in main books'
    };

    function applyVoucherTypeColour(type) {
        const panel = document.getElementById('panelVoucher');
        if (!panel) return;
        // Custom voucher types fall back to the plain look rather than
        // borrowing a colour that means something else.
        const known = Object.prototype.hasOwnProperty.call(VTYPE_BANNER, type);
        if (known) panel.setAttribute('data-vtype', type);
        else panel.removeAttribute('data-vtype');
        const txt = document.getElementById('vTypeBannerText');
        if (txt) txt.innerText = known ? VTYPE_BANNER[type] : '';
    }

    function toggleVoucherMode() {
        updateSchemeTick();
        const type = document.getElementById('vType').value;
        updateNarrationPartyBtn();
        applyVoucherTypeColour(type);
        refreshSettleBlock();
        const customType = customVoucherTypes.find(v => v.id === type);
        const isCash = (type === 'Payment' || type === 'Receipt');
        const isJournal = (type === 'Journal');
        const isOptional = (type === 'OptionalSales' || type === 'OptionalPurchase');
        const isDN = (type === 'DeliveryNote');
        const isRawPurchase = (type === 'RawPurchase');
        const isCustomNoGst = !!(customType && customType.gst === 'no');
        // A custom type marked "No" for Requires a Party behaves like a
        // Payment/Receipt structurally — no items, just an amount and an
        // account — so it can express things like Rent or Transport that
        // have no natural party. requiresParty defaults to true for older
        // custom types created before this option existed.
        const customNoParty = !!(customType && customType.requiresParty === 'no');
        const isCashLike = isCash || customNoParty;
        const customUsesCategory = !!(customType && customType.usesCategory === 'yes');

        // Journal has no party field at all — it picks its own two ledgers
        // directly, one of which may itself be a party or an account.
        document.getElementById('vPartyWrap').style.display = (customNoParty || isJournal) ? 'none' : 'block';
        document.getElementById('journalPanel').style.display = isJournal ? 'block' : 'none';
        if (isJournal) populateJournalLedgerDropdowns();
        document.getElementById('paymentPanel').style.display = isCashLike ? 'block' : 'none';
        // A custom no-party type has no ref-invoice to settle against —
        // hide that field, it only applies to real Payment/Receipt.
        document.getElementById('vRefInvoiceWrap').style.display = isCash ? 'block' : 'none';
        document.getElementById('itemBuilder').style.display = (isCashLike || isJournal) ? 'none' : 'block';
        document.getElementById('tempItemsWrap').style.display = (isCashLike || isJournal) ? 'none' : 'block';
        document.getElementById('totalsBox').style.display = (isCashLike || isJournal) ? 'none' : 'block';
        // Optional vouchers and no-GST custom types carry inventory but no GST split.
        document.getElementById('taxTypeWrap').style.display = (isCashLike || isJournal || isOptional || isDN || isCustomNoGst) ? 'none' : 'block';
        document.getElementById('optionalNoteWrap').style.display = (isOptional || isDN || isRawPurchase || !!customType) ? 'block' : 'none';
        document.getElementById('dnTransportWrap').style.display = isDN ? 'block' : 'none';
        if (isDN) {
            document.getElementById('optionalNoteWrap').innerHTML =
                '<div style="background: rgba(34,211,238,0.12); border:1px solid rgba(34,211,238,0.35); color:var(--cyan); padding:10px 14px; border-radius:12px; font-size:0.8rem;">'
                + '&#9432; A Delivery Note is a <strong>dispatch record only</strong>. It does not change stock, party balances, or GST.</div>';
        } else if (isRawPurchase) {
            document.getElementById('optionalNoteWrap').innerHTML =
                '<div style="background: rgba(52,211,153,0.12); border:1px solid rgba(52,211,153,0.35); color:var(--success); padding:10px 14px; border-radius:12px; font-size:0.8rem;">'
                + '&#9432; Increases the raw seed item\'s stock and updates the vendor\'s ledger, same as a Purchase. Tracked separately in the <strong>Raw Purchase Report</strong> rather than the normal Purchase/GST totals.</div>';
        } else if (isOptional) {
            document.getElementById('optionalNoteWrap').innerHTML =
                '<div style="background: rgba(251,191,36,0.12); border:1px solid rgba(251,191,36,0.35); color:#fbbf24; padding:10px 14px; border-radius:12px; font-size:0.8rem;">'
                + '&#9432; Optional vouchers are recorded separately. They do <strong>not</strong> affect party balances, main stock, sales/purchase totals, or GST.</div>';
        } else if (customType) {
            const stockTxt = customType.stockEffect === 'out' ? 'reduces stock'
                : customType.stockEffect === 'in' ? 'increases stock' : 'has no stock effect';
            const ledgerTxt = customNoParty ? 'has no party'
                : customType.ledgerEffect === 'debit' ? 'debits the party (they owe you)'
                : customType.ledgerEffect === 'credit' ? 'credits the party (you owe them)' : 'does not affect party balance';
            const booksTxt = customType.inMainBooks === 'no' ? 'It is kept off the main books.' : 'It counts in the main books and reports.';
            document.getElementById('optionalNoteWrap').innerHTML =
                '<div style="background: rgba(139,124,255,0.1); border:1px solid rgba(139,124,255,0.3); color:var(--violet); padding:10px 14px; border-radius:12px; font-size:0.8rem;">'
                + `&#9432; <strong>${escapeHtml(customType.name)}</strong>: ${stockTxt}, ${ledgerTxt}. ${booksTxt}</div>`;
        }

        // Sub-Ledger/Category applies to any inventory voucher (sale/purchase,
        // incl. optional) AND to a custom type that explicitly asked for it —
        // including the cash-like no-party ones (e.g. an Expense voucher
        // categorised as Rent / Transport / Labor). Journal has neither.
        document.getElementById('subLedgerWrap').style.display = (isCash || isJournal || (isCashLike && !customUsesCategory)) ? 'none' : 'block';
        // The Payment/Receipt panel already has its own narration field, and
        // Journal has its own too — this universal one only shows for
        // inventory-style vouchers.
        document.getElementById('vNarrationWrap').style.display = (isCash || isCashLike || isJournal) ? 'none' : 'block';
        if (!isCashLike && !isJournal) onRateModeChange();
        if ((!isCashLike && !isJournal) || customUsesCategory) populateSubLedgerDropdown();

        if (isCashLike) {
            populateAccountDropdown();
            if (isCash) populateRefInvoices();
        }
    }

    // Journal's two ledger pickers list every party and every cash/bank
    // account together, prefixed so it's clear which is which — a Journal
    // is the one place a party AND an account are both valid on either
    // side, unlike everywhere else in the app where they're kept separate.
    function populateJournalLedgerDropdowns() {
        const options = ['<option value="">-- Select Ledger --</option>'];
        if (parties.length) {
            options.push('<optgroup label="Parties">');
            parties.forEach(p => options.push(`<option value="party_${p.id}">${escapeHtml(p.name)} (${p.type})</option>`));
            options.push('</optgroup>');
        }
        if (accounts.length) {
            options.push('<optgroup label="Cash / Bank Accounts">');
            accounts.forEach(a => options.push(`<option value="account_${a.id}">${escapeHtml(a.name)} (${a.type})</option>`));
            options.push('</optgroup>');
        }
        const html = options.join('');
        document.getElementById('vJournalDebitLedger').innerHTML = html;
        document.getElementById('vJournalCreditLedger').innerHTML = html;
    }

    function populateAccountDropdown() {
        const sel = document.getElementById('vAccount');
        sel.innerHTML = '<option value="">-- Select Account --</option>';
        accounts.forEach(a => {
            sel.insertAdjacentHTML('beforeend', `<option value="${a.id}">${escapeHtml(a.name)} (${a.type})</option>`);
        });
    }

    // List the current party's open invoices matching the voucher type:
    // Receipt settles Sales; Payment settles Purchase.
    function populateRefInvoices() {
        const sel = document.getElementById('vRefInvoice');
        const type = document.getElementById('vType').value;
        const partyId = document.getElementById('vParty').value;
        const wantTypes = (type === 'Receipt') ? ['Sales'] : ['Purchase', 'RawPurchase'];

        sel.innerHTML = '<option value="">-- On Account (no specific invoice) --</option>';
        document.getElementById('refOutstandingWrap').style.display = 'none';

        if (!partyId) return;
        transactions
            .filter(t => t.partyId == partyId && wantTypes.includes(t.type))
            .filter(t => invoiceOutstanding(t) > 0.001)
            .sort((a, b) => a.id - b.id)
            .forEach(t => {
                const due = invoiceOutstanding(t);
                sel.insertAdjacentHTML('beforeend', `<option value="${t.id}">${t.invNo} - ${t.date} (Due: \u20B9${due.toLocaleString('en-IN', {minimumFractionDigits: 2})})</option>`);
            });
    }

    function autoFillFromInvoice() {
        const invId = document.getElementById('vRefInvoice').value;
        const wrap = document.getElementById('refOutstandingWrap');
        if (!invId) { wrap.style.display = 'none'; return; }
        const inv = transactions.find(t => t.id == invId);
        if (!inv) return;
        const due = invoiceOutstanding(inv);
        document.getElementById('vAmount').value = due.toLocaleString('en-IN', {minimumFractionDigits: 2});
        wrap.style.display = 'block';
        wrap.innerHTML = `Invoice <strong>${inv.invNo}</strong> total \u20B9${inv.grandTotal.toLocaleString('en-IN', {minimumFractionDigits: 2})}, outstanding <strong style="color:var(--accent);">\u20B9${due.toLocaleString('en-IN', {minimumFractionDigits: 2})}</strong>. You may enter a partial amount.`;
    }

    // Called when the party changes on the voucher form
    function dsIsDealer(pid) {
        return !!pid && dealerEntries.some(e => e.kind === 'dealer' && e.partyId == pid);
    }
    // The tick box only matters for a Sales voucher to a dealer in the scheme.
    function updateSchemeTick() {
        const w = document.getElementById('vSchemeWrap');
        const show = document.getElementById('vType').value === 'Sales' && dsIsDealer(document.getElementById('vParty').value);
        if (w) w.style.display = show ? 'block' : 'none';
        if (!show) document.getElementById('vInScheme').checked = true;
    }
    function updateEditSchemeTick() {
        const txn = transactions.find(t => t.id == document.getElementById('editTxnId').value);
        const show = !!txn && txn.type === 'Sales' && dsIsDealer(document.getElementById('editParty').value);
        document.getElementById('editSchemeWrap').style.display = show ? 'block' : 'none';
    }
    function onPartyChange() {
        const type = document.getElementById('vType').value;
        updateSchemeTick();
        updateNarrationPartyBtn();
        if (type === 'Payment' || type === 'Receipt') populateRefInvoices();
    }

    // -------------------------------------------------------------
    // Party search combobox for voucher entry — type to filter instead
    // of scrolling a long dropdown. #vParty (hidden) still holds the
    // selected party id, so every other function reading its value
    // keeps working unchanged.
    // -------------------------------------------------------------
    let vPartyFiltered = [];
    let vPartyActiveIndex = -1;

    function filterPartyDropdown() {
        // Typing invalidates whatever was previously selected until the
        // user picks a match again — prevents silently submitting against
        // a stale party if they start editing the text.
        document.getElementById('vParty').value = '';

        const q = document.getElementById('vPartySearch').value.trim().toLowerCase();
        const listEl = document.getElementById('vPartyList');
        document.getElementById('vPartyClearBtn').style.display = q ? 'block' : 'none';

        vPartyFiltered = parties.filter(p =>
            !q || p.name.toLowerCase().includes(q) || (p.type || '').toLowerCase().includes(q)
        );
        vPartyActiveIndex = -1;

        if (vPartyFiltered.length === 0) {
            listEl.innerHTML = '<div class="party-ac-empty">No matching party</div>';
        } else {
            listEl.innerHTML = vPartyFiltered.map((p, idx) => `
                <div class="party-ac-item" data-idx="${idx}" onclick="selectPartyFromList(${idx})">
                    ${escapeHtml(p.name)} <span style="color:var(--text-muted); font-size:0.8em;">(${escapeHtml(p.type)})</span>
                </div>
            `).join('');
        }
        listEl.style.display = 'block';
    }

    // "Name: Ramesh Patra" typed in the narration of a Sales / Payment /
    // Receipt voucher offers a one-tap "create this party" button. Works on
    // new vouchers only, and only when no party has been picked yet.
    function narrationPartyName(inputId) {
        // Capital "N:" marks the customer name, e.g. "N: Ramesh Patra, 2 bags".
        // The name runs up to the first comma / semicolon / new line.
        const m = /\bN\s*:\s*([^,;\n]+)/.exec(document.getElementById(inputId).value);
        return m ? m[1].trim().slice(0, 60) : '';
    }

    function updateNarrationPartyBtn() {
        const type = document.getElementById('vType').value;
        const inputId = type === 'Sales' ? 'vNarrationMain' : (type === 'Payment' || type === 'Receipt') ? 'vNarration' : '';
        document.querySelectorAll('.narr-party-create').forEach(el => { el.style.display = 'none'; el.innerHTML = ''; });
        if (!inputId || document.getElementById('vParty').value) return;
        const name = narrationPartyName(inputId);
        if (!name) return;
        const box = document.getElementById(inputId).parentElement.querySelector('.narr-party-create');
        if (!box) return;
        box.innerHTML = '<button type="button" class="btn-success" style="width:auto; padding:6px 14px; font-size:0.8rem;" onclick="createPartyFromNarration()">+ Create party \u201C' + escapeHtml(name) + '\u201D</button>';
        box.style.display = 'block';
    }

    async function createPartyFromNarration() {
        const type = document.getElementById('vType').value;
        const inputId = type === 'Sales' ? 'vNarrationMain' : 'vNarration';
        const name = narrationPartyName(inputId);
        if (!name) return;

        let party = parties.find(p => normalizeNameForDupCheck(p.name) === normalizeNameForDupCheck(name));
        if (party) {
            if (!(await confirmAsync(`A party named "${party.name}" already exists.\n\nUse that party for this voucher?`))) return;
        } else {
            const groupName = type === 'Payment' ? 'Sundry Creditors' : 'Sundry Debtors';
            const group = ledgerGroups.find(g => g.name === groupName);
            if (!group) return alert(`Ledger group "${groupName}" not found. Create the party from the Parties screen instead.`);
            party = { id: newId(parties), type: type === 'Payment' ? 'Vendor' : 'Customer', name,
                      phone: '', gstin: '', address: '', groupId: group.id, opening: 0, openingAsOf: '2000-01-01' };
            parties.push(party);
            localStorage.setItem('tally_mob_parties', JSON.stringify(parties));
            syncCloud();
        }
        document.getElementById('vParty').value = party.id;
        document.getElementById('vPartySearch').value = party.name;
        document.getElementById('vPartyClearBtn').style.display = 'block';
        onPartyChange();
        updateNarrationPartyBtn();
        render();
    }

    // Opens the phone's normal Messages app with a payment-reminder SMS
    // already typed for the party; the person still taps Send themselves
    // (a web app cannot send SMS silently). "Rs." instead of the rupee sign
    // keeps the text in plain SMS encoding so it isn't split into extra parts.
    function sendSmsReminder(partyId, amount) {
        const party = parties.find(p => p.id == partyId);
        if (!party) return;
        let phone = (party.phone || '').replace(/[^\d+]/g, '');
        if (!phone) return alert(`No phone number saved for ${party.name}. Add one from the Parties screen first.`);
        if (/^\d{10}$/.test(phone)) phone = '+91' + phone;
        const due = amount != null ? amount : partyBalance(party.id);
        if (!(due > 0.005)) return alert(`${party.name} has nothing outstanding.`);
        const amt = due.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        // Unpaid invoice numbers, oldest first (first 5; the rest are counted).
        const unpaid = transactions
            .filter(t => t.type === 'Sales' && !t.cancelled && t.partyId == party.id && invoiceOutstanding(t) > 0.001)
            .sort((a, b) => (a.date || '').localeCompare(b.date || ''))
            .map(t => t.invNo).filter(Boolean);
        let invText = '';
        if (unpaid.length) {
            invText = ` against invoice ${unpaid.slice(0, 5).join(', ')}`
                + (unpaid.length > 5 ? ` and ${unpaid.length - 5} more` : '');
        }
        const body = `Namaste ${party.name}, Rs. ${amt} is pending${invText} at Sarvadharani Seeds. Kindly pay at your earliest. Thank you.`;
        const sep = /iPhone|iPad|iPod/i.test(navigator.userAgent) ? '&' : '?';
        window.location.href = `sms:${phone}${sep}body=${encodeURIComponent(body)}`;
    }

    function clearPartySelection() {
        document.getElementById('vParty').value = '';
        document.getElementById('vPartySearch').value = '';
        document.getElementById('vPartyClearBtn').style.display = 'none';
        document.getElementById('vPartyList').style.display = 'none';
        onPartyChange();
        document.getElementById('vPartySearch').focus();
    }

    function selectPartyFromList(idx) {
        const p = vPartyFiltered[idx];
        if (!p) return;
        document.getElementById('vParty').value = p.id;
        document.getElementById('vPartySearch').value = p.name;
        document.getElementById('vPartyClearBtn').style.display = 'block';
        document.getElementById('vPartyList').style.display = 'none';
        onPartyChange();
        // If an item is already picked, refresh its suggested rate now that
        // the party (and therefore any rate history) has changed.
        if (document.getElementById('vItem').value) autoFillItem();
        warnIfPartyOwes(p.id);
    }

    // Pop-up when a Sales or Payment voucher is started for a Sundry Debtor
    // who still owes money. Informational only; never blocks posting.
    function warnIfPartyOwes(partyId) {
        const type = document.getElementById('vType').value;
        if (type !== 'Sales' && type !== 'Payment') return;
        const party = parties.find(x => x.id == partyId);
        if (!party) return;
        const group = ledgerGroups.find(g => g.id == party.groupId);
        if (!group || group.name !== 'Sundry Debtors') return;
        const bal = partyBalance(party.id);
        if (bal <= 0.005) return;
        alert(`${party.name} still owes you \u20B9${bal.toLocaleString('en-IN', {minimumFractionDigits: 2})}.`);
    }

    function handlePartyKeydown(e) {
        const listEl = document.getElementById('vPartyList');
        if (listEl.style.display === 'none') return;
        const items = listEl.querySelectorAll('.party-ac-item');

        if (e.key === 'ArrowDown') {
            e.preventDefault();
            vPartyActiveIndex = Math.min(vPartyActiveIndex + 1, items.length - 1);
            highlightPartyItem(items);
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            vPartyActiveIndex = Math.max(vPartyActiveIndex - 1, 0);
            highlightPartyItem(items);
        } else if (e.key === 'Enter') {
            e.preventDefault();
            if (vPartyActiveIndex >= 0 && vPartyFiltered[vPartyActiveIndex]) {
                selectPartyFromList(vPartyActiveIndex);
            } else if (vPartyFiltered.length === 1) {
                selectPartyFromList(0);
            }
        } else if (e.key === 'Escape') {
            listEl.style.display = 'none';
        }
    }

    function highlightPartyItem(items) {
        items.forEach((el, i) => el.classList.toggle('active', i === vPartyActiveIndex));
        if (items[vPartyActiveIndex]) items[vPartyActiveIndex].scrollIntoView({ block: 'nearest' });
    }

    // Close the party dropdown when tapping/clicking outside it.
    document.addEventListener('click', function(e) {
        const input = document.getElementById('vPartySearch');
        const list = document.getElementById('vPartyList');
        if (!input || !list) return;
        if (list.style.display === 'none') return;
        if (e.target === input || input.contains(e.target) || list.contains(e.target)) return;
        list.style.display = 'none';
    });

    // Guards the Post Voucher button against double-submits — a slow
    // network or an accidental double-tap could otherwise fire
    // submitVoucher() twice before the first call finishes, posting the
    // same sale as two separate vouchers. Disabling the button for the
    // full duration of submitVoucher() (including any stock-shortage
    // confirm dialog inside it) closes that window without needing to
    // touch submitVoucher()'s own internals or its several early-return
    // validation paths — whatever path it takes, this always re-enables
    // the button once it settles.
    let postVoucherInFlight = false;
    // ---- Edit a voucher inside the Post Voucher page ----
    // Sales, Purchase, Payment and Receipt open here, pre-filled; Save then
    // updates that same voucher (same number) instead of creating a new one.
    let postEditTxnId = null, postEditOpening = false;
    const POST_EDIT_TYPES = ['Sales', 'Purchase', 'Payment', 'Receipt'];

    function exitPostEditMode() {
        if (postEditTxnId === null) return;
        postEditTxnId = null;
        const $ = id => document.getElementById(id);
        $('vType').disabled = false;
        $('vEditBanner').style.display = 'none';
        $('postVoucherBtn').innerText = 'Post Voucher Entry';
        currentVoucherItems = []; renderTempItems();
        ['vAmount', 'vNarration', 'vNarrationMain', 'vTransportAmt', 'vPartySearch'].forEach(i => { $(i).value = ''; });
        $('vParty').value = ''; $('vPartyClearBtn').style.display = 'none';
        $('vSubLedger').value = ''; $('vRefInvoice').value = '';
        $('vDate').valueAsDate = new Date();
        toggleVoucherMode();
    }

    function openVoucherForEdit(txn) {
        const $ = id => document.getElementById(id);
        postEditOpening = true;
        try { openPanel('panelVoucher'); } finally { postEditOpening = false; }
        postEditTxnId = txn.id;
        $('vType').value = txn.type; toggleVoucherMode();
        $('vType').disabled = true;
        $('vDate').value = txn.date;
        $('vParty').value = txn.partyId || '';
        $('vPartySearch').value = txn.partyName || '';
        $('vPartyClearBtn').style.display = txn.partyId ? 'block' : 'none';
        updateSchemeTick();
        if (txn.type === 'Payment' || txn.type === 'Receipt') {
            populateRefInvoices();
            const ref = $('vRefInvoice');
            if (txn.refInvoiceId) {
                if (![...ref.options].some(o => o.value == txn.refInvoiceId)) {
                    ref.insertAdjacentHTML('beforeend', `<option value="${txn.refInvoiceId}">${escapeHtml(txn.refInvoiceNo || '')}</option>`);
                }
                ref.value = txn.refInvoiceId;
            }
            $('vAmount').value = txn.grandTotal;
            $('vAccount').value = txn.accountId || '';
            $('vNarration').value = txn.narration || '';
        } else {
            $('vTaxType').value = txn.taxType || (txn.rateMode === 'EXEMPT' ? 'EXEMPT' : 'INTRA');
            onRateModeChange();
            currentVoucherItems = (txn.items || []).map(it => ({
                itemId: it.itemId, name: it.name, hsn: it.hsn, uom: it.uom, qty: it.qty,
                inclRate: it.inclRate, gstRate: it.gstRate, masterRateAtSale: it.masterRateAtSale,
                enteredQty: it.enteredQty, enteredUnit: it.enteredUnit, enteredRate: it.enteredRate
            }));
            renderTempItems();
            $('vSubLedger').value = txn.subLedger || '';
            $('vNarrationMain').value = txn.narration || '';
            if (txn.type === 'Sales') $('vInScheme').checked = txn.inScheme !== false;
            if (txn.type === 'Purchase') {
                const tr = transactions.find(t => t.linkedPurchaseId == txn.id);
                $('vTransportAmt').value = tr ? tr.grandTotal : '';
                if (tr) $('vTransportAcc').value = tr.accountId;
            }
        }
        $('vSettleWrap').style.display = 'none';   // payments are changed from the Payment/Receipt vouchers
        $('postVoucherBtn').innerText = 'Update Voucher';
        $('vEditBanner').innerText = `Editing ${txn.invNo} \u2014 Update Voucher saves your changes to this same voucher.`;
        $('vEditBanner').style.display = 'block';
    }

    async function postVoucherGuarded() {
        if (postVoucherInFlight) return;
        postVoucherInFlight = true;
        const btn = document.getElementById('postVoucherBtn');
        if (btn) btn.disabled = true;
        try {
            await submitVoucher();
        } finally {
            postVoucherInFlight = false;
            if (btn) btn.disabled = false;
        }
    }

    async function submitVoucher() {
        if (!isAdmin() && !hasPermission('postVouchers')) return alert("Only an admin, or a user with 'Post new vouchers' turned on, can post a voucher.");
        const type = document.getElementById('vType').value;
        const customTypeDef = customVoucherTypes.find(v => v.id === type);
        const customNoPartyDef = !!(customTypeDef && customTypeDef.requiresParty === 'no');
        const isJournalType = (type === 'Journal');
        const partyId = document.getElementById('vParty').value;
        if (!customNoPartyDef && !isJournalType && !partyId) return alert("Please select a party.");
        const partyObj = parties.find(p => p.id == partyId);

        // ---- Journal: a manual adjustment directly between two ledgers,
        // each of which can be a party or a cash/bank account. No stock, no
        // GST, no invoice numbering series shared with anything else. ----
        if (isJournalType) {
            const debitVal = document.getElementById('vJournalDebitLedger').value;
            const creditVal = document.getElementById('vJournalCreditLedger').value;
            if (!debitVal) return alert("Please select the Debit ledger.");
            if (!creditVal) return alert("Please select the Credit ledger.");
            if (debitVal === creditVal) return alert("Debit and Credit ledgers must be different.");

            const amount = parseFloat(document.getElementById('vJournalAmount').value);
            if (isNaN(amount) || amount <= 0) return alert("Please enter a valid amount.");

            const parseLedgerRef = (val) => {
                const isParty = val.startsWith('party_');
                const rawId = val.replace(/^(party|account)_/, '');
                if (isParty) {
                    const p = parties.find(x => x.id == rawId);
                    return { kind: 'party', id: p ? p.id : null, name: p ? p.name : 'Unknown' };
                }
                const a = accounts.find(x => x.id == rawId);
                return { kind: 'account', id: a ? a.id : null, name: a ? a.name : 'Unknown' };
            };
            const debitRef = parseLedgerRef(debitVal);
            const creditRef = parseLedgerRef(creditVal);

            const journalTxn = {
                id: newId(transactions),
                invNo: nextVoucherNo('Journal', 'JRNL', null, document.getElementById('vDate').value),
                date: document.getElementById('vDate').value,
                type: 'Journal',
                journalDebit: debitRef,
                journalCredit: creditRef,
                narration: document.getElementById('vJournalNarration').value.trim(),
                items: [],
                taxable: 0,
                totalTax: 0,
                grandTotal: amount
            };

            transactions.push(journalTxn);
            localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
            syncCloud();

            document.getElementById('vJournalDebitLedger').value = '';
            document.getElementById('vJournalCreditLedger').value = '';
            document.getElementById('vJournalAmount').value = '';
            document.getElementById('vJournalNarration').value = '';
            document.getElementById('vDate').valueAsDate = new Date();
            render();
            logAudit('Created', journalTxn);
            haptic('success');
            showSyncToast('ok', `Journal posted \u2022 ${journalTxn.invNo}`);
            return;
        }

        // ---- Payment / Receipt, and any custom voucher type marked "No"
        // for Requires a Party (e.g. Rent, Transport, Bank Charges) — all
        // share the same cash-in/cash-out shape: an amount against an
        // account, no stock, no GST. ----
        if (type === 'Payment' || type === 'Receipt' || customNoPartyDef) {
            const amount = parseFloat(document.getElementById('vAmount').value);
            if (isNaN(amount) || amount <= 0) return alert("Please enter a valid amount.");

            const accountId = document.getElementById('vAccount').value;
            if (!accountId) return alert("Please select the cash/bank account.");

            const category = (customNoPartyDef && customTypeDef.usesCategory === 'yes')
                ? document.getElementById('vSubLedger').value : '';
            if (customNoPartyDef && customTypeDef.usesCategory === 'yes' && !category) {
                return alert("Please select a category.");
            }

            const refInvId = customNoPartyDef ? '' : document.getElementById('vRefInvoice').value;
            let refInvNo = '';
            if (refInvId) {
                const inv = transactions.find(t => t.id == refInvId);
                const editOld = postEditTxnId !== null ? transactions.find(t => t.id == postEditTxnId) : null;
                // While editing, this voucher's own old amount is not "used up" yet.
                const due = invoiceOutstanding(inv) + ((editOld && editOld.refInvoiceId == inv.id) ? editOld.grandTotal : 0);
                if (amount > due + 0.001) {
                    return alert(`Amount exceeds outstanding of \u20B9${due.toLocaleString('en-IN', {minimumFractionDigits: 2})} on ${inv.invNo}.`);
                }
                refInvNo = inv.invNo;
            }

            const accObj = accounts.find(a => a.id == accountId);

            const cashTxn = {
                id: newId(transactions),
                invNo: customNoPartyDef
                    ? nextVoucherNo('custom_' + type, customTypeDef.prefix || 'CV', null, document.getElementById('vDate').value)
                    : nextRefNo(type, document.getElementById('vDate').value),
                date: document.getElementById('vDate').value,
                type: type,
                accountId: accountId,
                accountName: accObj ? accObj.name : '',
                refInvoiceId: refInvId || null,
                refInvoiceNo: refInvNo,
                narration: document.getElementById('vNarration').value.trim(),
                partyId: partyObj ? partyObj.id : null,
                partyName: partyObj ? partyObj.name : (customNoPartyDef ? (customTypeDef.name || 'Expense') : 'Cash Party'),
                items: [],
                taxable: 0,
                totalTax: 0,
                grandTotal: amount
            };
            if (customNoPartyDef) {
                cashTxn.customVoucherTypeId = type;
                cashTxn.customVoucherTypeName = customTypeDef.name;
                cashTxn.inMainBooks = (customTypeDef.inMainBooks !== 'no');
                cashTxn.subLedger = category || '';
            }

            if (postEditTxnId !== null && !customNoPartyDef) {
                const old = transactions.find(t => t.id == postEditTxnId);
                if (old) {
                    Object.assign(old, { date: cashTxn.date, accountId: cashTxn.accountId, accountName: cashTxn.accountName,
                        refInvoiceId: cashTxn.refInvoiceId, refInvoiceNo: cashTxn.refInvoiceNo, narration: cashTxn.narration,
                        partyId: cashTxn.partyId, partyName: cashTxn.partyName, grandTotal: amount });
                    localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
                    syncCloud();
                    exitPostEditMode();
                    finishEdit(old);
                    return;
                }
            }
            transactions.push(cashTxn);
            localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
            syncCloud();

            document.getElementById('vAmount').value = '';
            document.getElementById('vNarration').value = '';
            document.getElementById('vRefInvoice').value = '';
            document.getElementById('refOutstandingWrap').style.display = 'none';
            document.getElementById('vDate').valueAsDate = new Date();
            render();
            if (!customNoPartyDef) populateRefInvoices();
            logAudit('Created', cashTxn);
            haptic('success');
            showSyncToast('ok', `${customNoPartyDef ? (customTypeDef.name || 'Expense') : type} posted \u2022 ${cashTxn.invNo}`);

            // Only refresh in place if the ledger panel is genuinely what's
            // on screen — see the matching comment at the Sales/Purchase
            // post site below for why the display-style check alone isn't
            // enough (e.g. posting via the ledger's own "+ New Voucher").
            if (lastLedger && lastLedger.kind === 'party' && lastLedger.id == partyId
                && document.getElementById('ledgerPrintArea').style.display === 'block'
                && document.getElementById('panelLedger').classList.contains('active')) {
                openLedgerStatement('party', partyId);
            }
            return;
        }

        // ---- Delivery Note (dispatch record only; no stock/ledger/GST effect) ----
        if (type === 'DeliveryNote') {
            if (currentVoucherItems.length === 0) return alert("Please add at least one item.");

            const dnMode = currentRateMode();
            let dnTotal = 0;
            const dnItems = currentVoucherItems.map(it => {
                const lineTotal = calculateLine(it.inclRate, it.qty, it.gstRate, dnMode).lineTotal;
                dnTotal += lineTotal;
                return { ...it, lineTotal: lineTotal };
            });

            const dnTxn = {
                id: newId(transactions),
                invNo: nextVoucherNo('DeliveryNote', 'DN', null, document.getElementById('vDate').value),
                date: document.getElementById('vDate').value,
                type: 'DeliveryNote',
                deliveryNote: true,
                rateMode: dnMode,
                subLedger: document.getElementById('vSubLedger').value || '',
                narration: document.getElementById('vNarrationMain').value.trim(),
                partyId: partyObj ? partyObj.id : null,
                partyName: partyObj ? partyObj.name : 'Cash Party',
                items: dnItems,
                taxable: 0,
                totalTax: 0,
                grandTotal: dnTotal,
                driverName: document.getElementById('dnDriverName').value.trim(),
                driverPhone: document.getElementById('dnDriverPhone').value.trim(),
                vehicleNo: document.getElementById('dnVehicleNo').value.trim(),
                vehicleType: document.getElementById('dnVehicleType').value.trim()
            };

            transactions.push(dnTxn);
            localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
            syncCloud();

            currentVoucherItems = [];
            renderTempItems();
            document.getElementById('vSubLedger').value = '';
            document.getElementById('vNarrationMain').value = '';
            document.getElementById('dnDriverName').value = '';
            document.getElementById('dnDriverPhone').value = '';
            document.getElementById('dnVehicleNo').value = '';
            document.getElementById('dnVehicleType').value = '';
            document.getElementById('vDate').valueAsDate = new Date();
            render();
            logAudit('Created', dnTxn);
            haptic('success');
            showSyncToast('ok', `Delivery Note created (dispatch record only) \u2022 ${dnTxn.invNo}`);
            return;
        }

        // ---- Custom Voucher Type (user-defined behavior) ----
        const customType = customVoucherTypes.find(v => v.id === type);
        if (customType) {
            if (currentVoucherItems.length === 0) return alert("Please add at least one item.");

            // Stock validation for "reduces stock" custom types
            if (customType.stockEffect === 'out') {
                for (const line of currentVoucherItems) {
                    const stItem = stockItems.find(s => s.id == line.itemId);
                    if (!stItem || stItem.qty < line.qty) {
                        alert(`Insufficient stock for ${line.name}! Available: ${stItem ? stItem.qty : 0}`);
                        return;
                    }
                }
            }

            const ctMode = (customType.gst === 'no') ? 'EXEMPT' : currentRateMode();
            const ctTaxType = (customType.gst === 'no') ? 'EXEMPT' : document.getElementById('vTaxType').value;

            let totalTaxable = 0, totalTax = 0, grandTotal = 0;
            const ctItems = currentVoucherItems.map(it => {
                const res = calculateLine(it.inclRate, it.qty, it.gstRate, ctMode);
                totalTaxable += res.taxable;
                totalTax += res.taxAmount;
                grandTotal += res.lineTotal;
                return { ...it, taxable: res.taxable, taxAmount: res.taxAmount, lineTotal: res.lineTotal };
            });

            // Apply stock effect
            if (customType.stockEffect === 'out' || customType.stockEffect === 'in') {
                currentVoucherItems.forEach(line => {
                    const stItem = stockItems.find(s => s.id == line.itemId);
                    if (stItem) {
                        if (customType.stockEffect === 'out') stItem.qty -= line.qty;
                        else stItem.qty += line.qty;
                    }
                });
                localStorage.setItem('tally_mob_stock', JSON.stringify(stockItems));
                syncCloud();
            }

            const ctTxn = {
                id: newId(transactions),
                invNo: nextVoucherNo('custom_' + type, customType.prefix || 'CV', null, document.getElementById('vDate').value),
                date: document.getElementById('vDate').value,
                type: type,
                customVoucherTypeId: type,
                customVoucherTypeName: customType.name,
                ledgerEffect: customType.ledgerEffect,
                inMainBooks: customType.inMainBooks !== 'no',
                taxType: ctTaxType,
                rateMode: ctMode,
                subLedger: document.getElementById('vSubLedger').value || '',
                narration: document.getElementById('vNarrationMain').value.trim(),
                partyId: partyObj ? partyObj.id : null,
                partyName: partyObj ? partyObj.name : 'Cash Party',
                items: ctItems,
                taxable: totalTaxable,
                totalTax: totalTax,
                grandTotal: grandTotal
            };

            transactions.push(ctTxn);
            localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
            syncCloud();

            currentVoucherItems = [];
            renderTempItems();
            document.getElementById('vSubLedger').value = '';
            document.getElementById('vNarrationMain').value = '';
            document.getElementById('vDate').valueAsDate = new Date();
            render();
            logAudit('Created', ctTxn);
            haptic('success');
            showSyncToast('ok', `${customType.name} created \u2022 ${ctTxn.invNo}`);
            return;
        }

        // ---- Optional Sale / Optional Purchase (off the main books) ----
        if (type === 'OptionalSales' || type === 'OptionalPurchase') {
            if (currentVoucherItems.length === 0) return alert("Please add at least one item.");

            const isSale = (type === 'OptionalSales');
            const optMode = currentRateMode();
            let grandTotal = 0;
            const optItems = currentVoucherItems.map(it => {
                const lineTotal = calculateLine(it.inclRate, it.qty, it.gstRate, optMode).lineTotal;
                grandTotal += lineTotal;
                return { ...it, lineTotal: lineTotal };
            });

            const optTxn = {
                id: newId(transactions),
                invNo: isSale ? nextVoucherNo('OptionalSales', 'OPT-S', null, document.getElementById('vDate').value) : nextVoucherNo('OptionalPurchase', 'OPT-P', null, document.getElementById('vDate').value),
                date: document.getElementById('vDate').value,
                type: type,
                optional: true,
                rateMode: optMode,
                subLedger: document.getElementById('vSubLedger').value || '',
                narration: document.getElementById('vNarrationMain').value.trim(),
                partyId: partyObj ? partyObj.id : null,
                partyName: partyObj ? partyObj.name : 'Cash Party',
                items: optItems,
                taxable: 0,
                totalTax: 0,
                grandTotal: grandTotal
            };

            transactions.push(optTxn);
            localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
            syncCloud();

            currentVoucherItems = [];
            renderTempItems();
            document.getElementById('vSubLedger').value = '';
            document.getElementById('vNarrationMain').value = '';
            document.getElementById('vDate').valueAsDate = new Date();
            render();
            alert(`Optional voucher ${optTxn.invNo} saved (kept off the main books).`);
            return;
        }

        // ---- Sales / Purchase / Raw Purchase ----
        if (currentVoucherItems.length === 0) return alert("Please add at least one item.");

        const taxType = document.getElementById('vTaxType').value;
        const rateMode = currentRateMode();
        const isRawPurchase = (type === 'RawPurchase');

        // Editing: put the old voucher's stock back first, so the stock check
        // below sees what is really available. Restored on any early exit.
        const editTxn = postEditTxnId !== null ? transactions.find(t => t.id == postEditTxnId) : null;
        const stockBackup = editTxn ? JSON.stringify(stockItems) : null;
        if (editTxn) {
            const grossNew = currentVoucherItems.reduce((a, l) => a + l.qty * l.inclRate, 0);
            const settled = transactions.filter(t => t.refInvoiceId == editTxn.id).reduce((a, c) => a + c.grandTotal, 0);
            if (settled > 0 && grossNew < settled - 0.001) {
                return alert(`New total \u20B9${money(grossNew)} is less than \u20B9${money(settled)} already settled by linked payments. Adjust or delete those first.`);
            }
            const d0 = stockDirection(editTxn.type);
            (editTxn.items || []).forEach(line => {
                const it = stockItems.find(x => x.id == line.itemId);
                if (it) it.qty += d0 * line.qty;
            });
        }
        const undoStock = () => { if (stockBackup) stockItems = JSON.parse(stockBackup); };

        // Stock check — Sales no longer blocks an oversell outright. If any
        // line would take an item's stock below zero, warn with exactly how
        // short it is and let the person decide: Cancel keeps the voucher
        // unposted (same as before), OK posts it anyway and the item's
        // quantity goes negative, showing clearly in Stock Summary until a
        // later Purchase brings it back up.
        if (type === 'Sales') {
            const shortages = [];
            for (let line of currentVoucherItems) {
                const stItem = stockItems.find(s => s.id == line.itemId);
                const available = stItem ? stItem.qty : 0;
                if (available < line.qty) shortages.push(`${line.name}: only ${available} in stock, selling ${line.qty}`);
            }
            if (shortages.length > 0) {
                const proceed = await confirmAsync(
                    `This sale goes below available stock:\n\n${shortages.join('\n')}\n\nPost it anyway? Stock will show negative until you purchase more.`
                );
                if (!proceed) { undoStock(); return; }
            }
        }

        const transport = (type === 'Purchase' || isRawPurchase) ? readTransport('vTransportAmt', 'vTransportAcc') : { amt: 0 };
        if (!transport) { undoStock(); return; }

        // Adjust Stock — Raw Purchase behaves exactly like a Purchase (stock
        // goes up), it just lands specifically on the raw seed item selected
        // and is tagged separately so it can be tracked on its own.
        currentVoucherItems.forEach(line => {
            const stItem = stockItems.find(s => s.id == line.itemId);
            if (stItem) {
                if (type === 'Sales') stItem.qty -= line.qty;
                else stItem.qty += line.qty; // Purchase or RawPurchase: stock in
                // First time a variety is bought as a Raw Purchase, tag the
                // item itself as raw material so the Conversion screen and
                // Raw Purchase Report can find it.
                if (isRawPurchase) stItem.rawMaterial = true;
            }
        });
        localStorage.setItem('tally_mob_stock', JSON.stringify(stockItems));
        syncCloud();

        // Process Totals
        let totalTaxable = 0, totalTax = 0, grandTotal = 0;
        const processedItems = currentVoucherItems.map(it => {
            const taxRes = calculateLine(it.inclRate, it.qty, it.gstRate, rateMode);
            totalTaxable += taxRes.taxable;
            totalTax += taxRes.taxAmount;
            grandTotal += taxRes.lineTotal;

            return {
                ...it,
                taxable: taxRes.taxable,
                taxAmount: taxRes.taxAmount,
                lineTotal: taxRes.lineTotal
            };
        });

        const invPrefix = type === 'Sales' ? 'INV' : isRawPurchase ? 'RPUR' : 'PUR';
        const counterKey = type === 'Sales' ? 'Sales' : isRawPurchase ? 'RawPurchase' : 'Purchase';
        let txn = {
            id: newId(transactions),
            invNo: editTxn ? editTxn.invNo : nextVoucherNo(counterKey, invPrefix, null, document.getElementById('vDate').value),
            date: document.getElementById('vDate').value,
            type: type,
            rawPurchase: isRawPurchase,
            taxType: taxType,
            rateMode: rateMode,
            subLedger: document.getElementById('vSubLedger').value || '',
            narration: document.getElementById('vNarrationMain').value.trim(),
            partyId: partyObj ? partyObj.id : null,
            partyName: partyObj ? partyObj.name : 'Cash Party',
            ...((type === 'Sales' && partyObj && dsIsDealer(partyObj.id)) ? { inScheme: document.getElementById('vInScheme').checked } : {}),
            items: processedItems,
            taxable: totalTaxable,
            totalTax: totalTax,
            grandTotal: grandTotal
        };

        if (editTxn) {
            // Keep the voucher's own id/number/extras (discount, lot links); replace what the page edits.
            const keepDiscount = Number(editTxn.discount) || 0;
            const { id: _i, invNo: _n, ...fresh } = txn;
            Object.assign(editTxn, fresh);
            if (!('inScheme' in fresh)) delete editTxn.inScheme;
            if (keepDiscount > 0) editTxn.grandTotal = Math.max(0, grandTotal - keepDiscount);
            txn = editTxn;
            syncEditTransport(txn, transport);
            localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
            syncCloud();
            exitPostEditMode();
            finishEdit(txn);
            return;
        }
        transactions.push(txn);
        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        syncCloud();
        if (transport.amt > 0) postTransportExpense(txn, transport.amt, transport.acc);
        document.getElementById('vTransportAmt').value = '';

        currentVoucherItems = [];
        renderTempItems();
        document.getElementById('vSubLedger').value = '';
        document.getElementById('vNarrationMain').value = '';
        document.getElementById('vInScheme').checked = true;
        document.getElementById('vDate').valueAsDate = new Date();
        render();
        logAudit('Created', txn);
        haptic('success');

        // Settle-on-post: if the person marked this invoice paid, create the
        // matching Receipt/Payment now and link it via refInvoiceId — the
        // exact same shape a manually posted, manually linked voucher has,
        // so ledgers, Pending to Receive/Pay and reports all treat it
        // identically. Done after the invoice is saved so a failure here
        // can never lose the invoice itself.
        try {
            const settleMode = (document.getElementById('vSettleMode') || {}).value || 'none';
            if (settleMode !== 'none' && (type === 'Sales' || type === 'Purchase' || isRawPurchase)) {
                const settleAccId = document.getElementById('vSettleAccount').value;
                const settleAcc = accounts.find(a => a.id == settleAccId);
                let payAmt = (settleMode === 'full')
                    ? grandTotal
                    : parseFloat(document.getElementById('vSettleAmount').value);

                if (!settleAcc) {
                    alert('Voucher posted, but no Cash/Bank account was selected, so no payment entry was made. Post it separately.');
                } else if (isNaN(payAmt) || payAmt <= 0) {
                    alert('Voucher posted, but the payment amount was not valid, so no payment entry was made. Post it separately.');
                } else {
                    // Never record more money than the invoice is worth.
                    if (payAmt > grandTotal) payAmt = grandTotal;
                    const settleType = (type === 'Sales') ? 'Receipt' : 'Payment';
                    const settleTxn = {
                        id: newId(transactions),
                        invNo: nextRefNo(settleType, txn.date),
                        date: txn.date,
                        type: settleType,
                        accountId: settleAcc.id,
                        accountName: settleAcc.name,
                        refInvoiceId: txn.id,
                        refInvoiceNo: txn.invNo,
                        narration: 'Auto-posted with ' + txn.invNo,
                        partyId: txn.partyId,
                        partyName: txn.partyName,
                        items: [],
                        taxable: 0,
                        totalTax: 0,
                        grandTotal: payAmt
                    };
                    transactions.push(settleTxn);
                    localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
                    syncCloud();
                    logAudit('Created', settleTxn, 'Auto-posted against ' + txn.invNo);
                    render();
                }
            }
            // Reset for the next voucher so a paid sale doesn't silently
            // mark the following one as paid too.
            const modeSel = document.getElementById('vSettleMode');
            if (modeSel) { modeSel.value = 'none'; toggleSettleFields(); }
            const amtEl = document.getElementById('vSettleAmount');
            if (amtEl) amtEl.value = '';
        } catch (e) {
            console.error('Settle-on-post failed:', e);
            alert('The voucher was posted, but the linked payment entry could not be created. Please post it separately.');
        }
        showSyncToast('ok', `${type === 'Sales' ? 'Sale' : isRawPurchase ? 'Raw purchase' : 'Purchase'} posted \u2022 ${txn.invNo}`);
        
        // Refresh Ledger if open — but only if it's genuinely the panel on
        // screen right now, not just still carrying its old display style
        // from before something else (e.g. this very voucher, posted via
        // the ledger's own "+ New Voucher") opened on top of it. Without
        // this check, posting would yank the person straight back to the
        // ledger and leave the Back button pointing at a stale Post
        // Voucher screen instead of wherever they actually came from.
        if (lastLedger && lastLedger.kind === 'party' && lastLedger.id == partyId
            && document.getElementById('ledgerPrintArea').style.display === 'block'
            && document.getElementById('panelLedger').classList.contains('active')) {
            openLedgerStatement('party', partyId);
        }
    }

    // ============ EDIT VOUCHER ============
    // A single popup that adapts to the voucher type. Editing safely reverses
    // the old voucher's stock/settlement effect and applies the new values.

    function isInventoryType(type) {
        if (type === 'Sales' || type === 'Purchase' || type === 'RawPurchase' || type === 'OptionalSales'
            || type === 'OptionalPurchase' || type === 'DeliveryNote') return true;
        if (isCustomNoPartyType(type)) return false; // cash-out custom types (e.g. Expense) are not inventory vouchers
        return customVoucherTypes.some(v => v.id === type);
    }
    function affectsMainStock(type) {
        if (type === 'Sales' || type === 'Purchase' || type === 'RawPurchase') return true; // optional/DN never touch main stock
        const vt = customVoucherTypes.find(v => v.id === type);
        return !!(vt && (vt.stockEffect === 'out' || vt.stockEffect === 'in'));
    }
    // Direction: +1 means "reduces stock on post" (like Sales), -1 means
    // "increases stock on post" (like Purchase). Used so the edit modal can
    // reverse/reapply a custom voucher's stock effect symmetrically.
    function stockDirection(type) {
        if (type === 'Sales') return 1;
        if (type === 'Purchase' || type === 'RawPurchase') return -1;
        const vt = customVoucherTypes.find(v => v.id === type);
        if (vt && vt.stockEffect === 'out') return 1;
        if (vt && vt.stockEffect === 'in') return -1;
        return 0;
    }

    // Self-healing stock recalculation. item.qty is normally nudged up or
    // down incrementally on every post/edit/delete — convenient, but it
    // means any single missed reversal (a bad edit, a half-applied cloud
    // sync between devices, anything) leaves it permanently out of step
    // with what "Total Purchased" / "Total Sold" actually add up to, with
    // nothing to ever bring it back in line on its own.
    //
    // This instead throws away the stored running balance and rebuilds
    // every item's qty from zero by replaying the full transaction ledger
    // — the exact same source of truth the item summary screen already
    // sums Purchased/Sold from. Called on every render(), so stock can
    // never silently drift again: whatever the ledger says is correct,
    // the displayed "In Stock" figure is forced to match it immediately.
    // Pure transaction-driven net change for every stock item in one pass —
    // purchases and "in" custom types add, sales and "out" custom types
    // subtract, conversions move raw material into processed goods. This
    // deliberately knows nothing about openingQty itself; callers combine
    // the two. Shared by recalcStockFromLedger() (every render) and the
    // item-save handler above (once per save, to back-solve openingQty from
    // whatever current stock figure was typed in).
    //
    // Each item only counts transactions from its OWN openingAsOf date
    // onward — same "opening + everything since openingAsOf" pattern as
    // accountBalanceAsOf/partyBalanceAsOf above. This is what makes Start
    // New Financial Year safe for stock: rolling an item's closing qty
    // into its new Opening Qty, and moving openingAsOf forward to match,
    // means transactions before that date stop being counted a second
    // time — they're already folded into the new opening figure.
    function netLedgerQtyByItem() {
        const net = {};
        const cutoff = {};
        stockItems.forEach(s => { net[s.id] = 0; cutoff[s.id] = s.openingAsOf || '2000-01-01'; });
        transactions.forEach(t => {
            if (t.conversion) {
                if (t.rawItemId != null && net[t.rawItemId] !== undefined && !(t.date < cutoff[t.rawItemId])) net[t.rawItemId] -= (t.rawQty || 0);
                if (t.processedItemId != null && net[t.processedItemId] !== undefined && !(t.date < cutoff[t.processedItemId])) net[t.processedItemId] += (t.outQty || 0);
                return;
            }
            if (!t.items || !affectsMainStock(t.type)) return;
            const dir = stockDirection(t.type);
            t.items.forEach(line => {
                if (line.itemId == null || net[line.itemId] === undefined) return;
                if (t.date < cutoff[line.itemId]) return; // predates this item's own opening-balance cutoff — already folded into openingQty
                net[line.itemId] -= dir * line.qty;
            });
        });
        return net;
    }

    function recalcStockFromLedger() {
        const net = netLedgerQtyByItem();
        let changed = false;
        stockItems.forEach(s => {
            // One-time migration for an item that predates openingQty.
            // This USED to back-calculate an opening balance from whatever
            // qty happened to be cached on this device at the moment the
            // migration first ran — but that figure isn't trustworthy: if
            // this device hadn't yet re-rendered since the ledger-only fix
            // that came before openingQty, or pulled back a stale value via
            // sync, the OLD bug's wrong number got permanently canonised as
            // real opening stock instead of healing to 0 (exactly what
            // happened here — Purchased 50, Sold 50, but a leftover "1"
            // got locked in as Opening Qty instead of clearing to 0).
            // Defaulting to 0 is deterministic and correct for a shop
            // whose stock has always come through tracked Purchase entries;
            // any item with genuine un-invoiced opening stock can still
            // have that entered via Edit Stock Item, which now holds it
            // correctly (see the item-form submit handler above).
            if (s.openingQty === undefined) {
                s.openingQty = 0;
                changed = true;
            }
            const correct = s.openingQty + (net[s.id] || 0);
            if (s.qty !== correct) { s.qty = correct; changed = true; }
        });
        if (changed) localStorage.setItem('tally_mob_stock', JSON.stringify(stockItems));
    }

    // Clears one item's Opening Qty back to 0 — the quick per-item fix for
    // the migration mistake described above: a stale pre-fix number that
    // got locked in as if it were real opening stock. In Stock immediately
    // becomes whatever this item's own transactions add up to.
    //
    // openingAsOf is what tells the two cases apart. A leftover migration
    // artifact never has it set — the old migration only ever touched
    // openingQty. A REAL opening balance, from Start New Financial Year,
    // always sets both together. So an item with openingAsOf present isn't
    // a bug to clean up — it's this item's actual carried-forward stock
    // from closing the books, and clearing it to 0 would erase real
    // trading history, not fix anything. Still allowed if an admin
    // deliberately wants that, but the warning has to say so honestly
    // instead of describing it as a fix.
    async function resetItemOpeningQty(itemId) {
        if (!isAdmin() && !hasPermission('editItem')) return alert("Only an admin, or a user with 'Edit a stock item' turned on, can reset an item's opening quantity.");
        const item = stockItems.find(s => s.id == itemId);
        if (!item) return;
        if ((item.openingQty || 0) === 0) return alert("Opening Qty is already 0 for this item.");

        if (item.openingAsOf) {
            const ok = await confirmAsync(
                `"${item.name}"'s Opening Qty of ${item.openingQty} ${item.uom} isn't a leftover bug — it's this item's real carried-forward stock as of ${item.openingAsOf}, set when a financial year was closed.\n\n`
                + `Clearing it to 0 will erase that opening balance, not fix anything. Only proceed if you're deliberately correcting it (in which case Edit Stock Item, entering the right count directly, is usually what you want instead).\n\n`
                + `Clear it to 0 anyway?`
            );
            if (!ok) return;
        } else {
            if (!(await confirmAsync(`Reset "${item.name}"'s Opening Qty from ${item.openingQty} to 0? In Stock will then be purely what its Purchase/Sale entries add up to.`))) return;
        }

        item.openingQty = 0;
        recalcStockFromLedger();
        syncCloud();
        render();
        if (typeof viewStockItem === 'function') viewStockItem(itemId);
    }

    // Bulk version of the fix above, for a device where several items
    // picked up a bogus Opening Qty the same way — shows exactly what will
    // change before touching anything, since this alters stock data across
    // the whole item list at once.
    //
    // Deliberately excludes any item with openingAsOf set (see
    // resetItemOpeningQty above): this bulk tool exists to sweep up
    // migration artifacts, not to mass-clear real financial-year opening
    // balances. Those stay untouched here even if nonzero — fixing one of
    // those, if it's ever genuinely wrong, is a deliberate one-item
    // decision via resetItemOpeningQty or Edit Stock Item, never a bulk
    // sweep.
    async function resetAllOpeningQuantities() {
        if (!isAdmin()) return alert("Only an admin can reset opening quantities for every item at once.");
        const affected = stockItems.filter(s => (s.openingQty || 0) !== 0 && !s.openingAsOf);
        const protectedCount = stockItems.filter(s => (s.openingQty || 0) !== 0 && s.openingAsOf).length;

        if (affected.length === 0) {
            return alert(protectedCount > 0
                ? `Nothing to fix. ${protectedCount} item(s) have a nonzero Opening Qty, but each is a real financial-year opening balance (not a bug) — use Reset to 0 on an individual item if one genuinely needs correcting.`
                : "Every item's Opening Qty is already 0 — nothing to fix.");
        }

        const preview = affected.slice(0, 15)
            .map(s => `\u2022 ${s.name}: ${s.openingQty} ${s.uom} \u2192 0`)
            .join('\n') + (affected.length > 15 ? `\n\u2026 and ${affected.length - 15} more` : '');

        const ok = await confirmAsync(
            `Reset Opening Qty to 0 for ${affected.length} item(s), so In Stock becomes purely what Purchase/Sale/etc. entries add up to:\n\n${preview}\n\n`
            + `If any of these genuinely has real stock that was never entered as a Purchase in this app, re-enter that amount afterward via Edit Stock Item.`
            + (protectedCount > 0 ? `\n\n(${protectedCount} other item(s) with a real financial-year opening balance are left untouched.)` : '')
            + `\n\nProceed?`
        );
        if (!ok) return;

        affected.forEach(s => { s.openingQty = 0; });
        localStorage.setItem('tally_mob_stock', JSON.stringify(stockItems));
        recalcStockFromLedger();
        syncCloud();
        render();
        alert(`Done — ${affected.length} item(s) now show stock purely from transactions.`);
    }

    // ---- Alter Voucher (search any voucher, then reuse the Edit popup) ----
    function renderAlterVoucherSearch() {
        const q = (document.getElementById('avSearch').value || '').trim().toLowerCase();
        const body = document.getElementById('alterVoucherBody');
        body.innerHTML = '';

        let rows = transactions.slice().sort((a, b) => b.id - a.id);
        if (q) {
            rows = rows.filter(t =>
                (t.invNo || '').toLowerCase().includes(q) ||
                (t.partyName || '').toLowerCase().includes(q) ||
                (t.type || '').toLowerCase().includes(q) ||
                (t.customVoucherTypeName || '').toLowerCase().includes(q)
            );
        }
        // Without a search term, keep the list to a sane size (most recent
        // first) rather than dumping the entire history at once.
        if (!q) rows = rows.slice(0, 50);

        if (rows.length === 0) {
            body.innerHTML = '<tr><td colspan="6" style="text-align:center; color:var(--text-muted);">No matching vouchers.</td></tr>';
            return;
        }
        rows.forEach(t => {
            const typeLabel = t.customVoucherTypeName || t.type;
            body.insertAdjacentHTML('beforeend', `
                <tr>
                    <td>${t.date}</td>
                    <td>${escapeHtml(typeLabel)}</td>
                    <td>${escapeHtml(t.invNo)}</td>
                    <td>${escapeHtml(t.partyName || '-')}</td>
                    <td>\u20B9${money(t.grandTotal)}</td>
                    <td><button onclick="openEditModal(${t.id})" style="padding:4px 10px; font-size:0.75rem; width:auto;">Edit</button></td>
                </tr>
            `);
        });
        if (!q && transactions.length > 50) {
            body.insertAdjacentHTML('beforeend', `<tr><td colspan="6" style="text-align:center; color:var(--text-muted); font-size:0.75rem;">Showing the 50 most recent. Type above to search the full history.</td></tr>`);
        }
    }

    // Working copy of an edited voucher's line items — lets the Edit modal
    // add/remove items freely without being tied to fixed array indices.
    let editWorkingItems = [];
    let editRowIdSeq = 0;
    let editWorkingItemsOriginal = []; // snapshot of rates as the voucher was BEFORE this edit session, for "Reset to item rates"

    function renderEditItemsList() {
        const list = document.getElementById('editItemsList');
        if (editWorkingItems.length === 0) {
            list.innerHTML = '<div style="padding:10px 0; color:var(--text-muted); font-size:0.85rem;">No items \u2014 add at least one below before saving.</div>';
            return;
        }
        // One compact row per item. The previous layout gave a full-width
        // box to a single-digit Qty and a full-width red bar to Remove —
        // the least-used control taking the most space — so three items
        // filled the screen. Name left, two small number boxes, small \u2715.
        list.innerHTML = `
            <div class="ln-head">
                <span></span><span>Qty</span><span>Rate</span><span></span>
            </div>` + editWorkingItems.map(it => `
            <div class="edit-line-row">
                <div class="ln-name">${escapeHtml(it.name)}<span class="ln-uom">${escapeHtml(it.uom)}</span></div>
                <input class="ln-num" type="number" min="0" step="any" value="${it.qty}"
                       aria-label="Quantity" oninput="updateEditRow(${it.rowId}, 'qty', this.value)">
                <input class="ln-num" type="number" min="0" step="any" value="${it.inclRate}"
                       aria-label="Rate including GST" oninput="updateEditRow(${it.rowId}, 'inclRate', this.value)">
                <button type="button" class="ln-del" title="Remove this item"
                        onclick="removeEditRow(${it.rowId})">&#10005;</button>
            </div>
        `).join('');
    }

    // Base (undiscounted) total from the line items as currently entered —
    // used as the reference point for both the Discount field and the
    // direct Total-override field, so switching between them is consistent.
    function editBaseTotal() {
        let total = 0;
        editWorkingItems.forEach(it => { total += (it.qty || 0) * (it.inclRate || 0); });
        return total;
    }

    // Scales every line's inclRate by the same factor so the invoice adds
    // up to the target total. Rates stay GST-inclusive, so tax recalculates
    // correctly from the scaled rate — this is why a discount or a typed
    // total isn't just subtracted at the end, it has to flow back into the
    // rates themselves.
    function scaleEditRatesToTotal(targetTotal) {
        const base = editBaseTotal();
        if (base <= 0) return; // nothing to scale from
        const factor = targetTotal / base;
        editWorkingItems.forEach(it => { it.inclRate = it.inclRate * factor; });
        renderEditItemsList();
    }

    // Switching mode always clears whatever the other mode had set, so the
    // voucher can never end up carrying a stale discount AND an override.
    function onEditAdjustModeChange() {
        const mode = document.getElementById('editAdjustMode').value;
        const disc = document.getElementById('editDiscount');
        const over = document.getElementById('editTotalOverride');
        const reset = document.getElementById('editAdjustReset');
        disc.style.display = (mode === 'discount') ? '' : 'none';
        over.style.display = (mode === 'total') ? '' : 'none';
        reset.style.display = (mode === 'none') ? 'none' : '';
        if (mode === 'none') {
            // clearEditTotalAdjust() asks for confirmation because it undoes
            // rate changes — only worth asking if something was actually
            // applied, otherwise switching back to "No adjustment" nags for
            // no reason.
            const applied = (parseFloat(disc.value) || 0) > 0 || (parseFloat(over.value) || 0) > 0;
            if (applied) clearEditTotalAdjust();
            else document.getElementById('editDiscountNote').innerText = '';
        } else {
            const field = (mode === 'discount') ? disc : over;
            field.value = '';
            // scrollIntoView first, THEN focus on the next frame. Focusing
            // straight away summons the keyboard immediately, which shrinks
            // the visible area before the scroll has settled — on a long
            // edit form the field can end up hidden behind the keyboard or
            // off the bottom of the screen, so tapping the dropdown looked
            // like nothing had happened.
            field.scrollIntoView({ block: 'center', behavior: 'smooth' });
            setTimeout(() => field.focus(), 300);
        }
    }

    // Discount is now taken off the TOTAL and the line rates are left
    // exactly as entered. Previously it scaled every rate down
    // proportionally, so a Rs.265 bag printed as Rs.240 on the invoice and
    // the customer couldn't recognise the price they were quoted.
    //
    // This is safe for GST here specifically because the GST reports
    // compute tax from each item's MASTER rate at the time of sale
    // (reportTaxForSale), not from the rate typed at the counter — so
    // changing the counter total cannot move the filing figures. Verified:
    // a discounted and an undiscounted sale of the same item produce
    // identical taxable and tax values in the GST report.
    function onEditDiscountInput() {
        const discount = parseFloat(document.getElementById('editDiscount').value) || 0;
        document.getElementById('editTotalOverride').value = '';
        // Rates are never touched now, so any earlier scaling is undone
        // before applying the new figure.
        restoreEditOriginalRates();
        editDiscountAmount = discount > 0 ? discount : 0;
        if (discount <= 0) {
            document.getElementById('editDiscountNote').innerText = '';
            recomputeEditTotal();
            return;
        }
        const base = editOriginalBaseTotal();
        const target = Math.max(0, base - discount);
        document.getElementById('editDiscountNote').innerText =
            `Item rates unchanged. \u20B9${discount.toLocaleString('en-IN', {minimumFractionDigits: 2})} off the total: `
            + `\u20B9${base.toLocaleString('en-IN', {minimumFractionDigits: 2})} \u2192 \u20B9${target.toLocaleString('en-IN', {minimumFractionDigits: 2})}.`;
        recomputeEditTotal();
    }

    function onEditTotalOverrideInput() {
        const target = parseFloat(document.getElementById('editTotalOverride').value);
        document.getElementById('editDiscount').value = '';
        if (isNaN(target) || target < 0) {
            document.getElementById('editDiscountNote').innerText = '';
            recomputeEditTotal();
            return;
        }
        const base = editOriginalBaseTotal();
        document.getElementById('editDiscountNote').innerText =
            `Rates scaled so the invoice totals \u20B9${target.toLocaleString('en-IN', {minimumFractionDigits: 2})} (was \u20B9${base.toLocaleString('en-IN', {minimumFractionDigits: 2})}).`;
        scaleEditRatesToTotal(target);
        recomputeEditTotal();
    }

    // The total BEFORE any discount/override this editing session has
    // applied — captured once when the edit modal opens, so repeatedly
    // adjusting the discount field scales from the same starting point
    // instead of compounding on top of the last scale.
    let editOriginalTotalSnapshot = 0;
    function editOriginalBaseTotal() { return editOriginalTotalSnapshot; }

    // Discount held against the voucher rather than baked into the rates.
    let editDiscountAmount = 0;

    // Puts every line back to the rate it was opened with. Needed because
    // the "set final total" mode still scales rates, so switching from that
    // to a discount must first undo the scaling.
    function restoreEditOriginalRates() {
        editWorkingItems.forEach(it => {
            const orig = editWorkingItemsOriginal.find(o => o.rowId === it.rowId);
            if (orig) it.inclRate = orig.inclRate;
        });
        renderEditItemsList();
    }

    async function clearEditTotalAdjust() {
        if (!(await confirmAsync('Reset every line back to its original rate, undoing any discount or total override made this session?'))) return;
        editDiscountAmount = 0;
        editWorkingItems.forEach(it => {
            const orig = editWorkingItemsOriginal.find(o => o.rowId === it.rowId);
            if (orig) it.inclRate = orig.inclRate;
        });
        document.getElementById('editDiscount').value = '';
        document.getElementById('editTotalOverride').value = '';
        document.getElementById('editDiscountNote').innerText = '';
        renderEditItemsList();
        recomputeEditTotal();
    }

    function updateEditRow(rowId, field, value) {
        const row = editWorkingItems.find(r => r.rowId === rowId);
        if (!row) return;
        row[field] = parseFloat(value) || 0;
        // A manual line edit supersedes any discount/total-override figure
        // shown — clear those inputs so they don't display a stale number
        // that no longer matches what's actually on screen.
        document.getElementById('editDiscount').value = '';
        document.getElementById('editTotalOverride').value = '';
        document.getElementById('editDiscountNote').innerText = '';
        recomputeEditTotal();
    }

    async function removeEditRow(rowId) {
        if (editWorkingItems.length <= 1) return alert("A voucher needs at least one item \u2014 add a replacement first, or delete the whole voucher instead of emptying it.");
        if (!(await confirmAsync("Remove this item from the voucher?"))) return;
        editWorkingItems = editWorkingItems.filter(r => r.rowId !== rowId);
        renderEditItemsList();
        recomputeEditTotal();
    }

    function onEditAddItemChange() {
        const id = document.getElementById('editAddItemSelect').value;
        const item = stockItems.find(s => s.id == id);
        document.getElementById('editAddItemRate').value = item ? item.rate : '';
        updateEditQtlRow();
    }

    // Quintal alternate unit on the add-item row (bag items with a known weight).
    function editAddItemPackKg() {
        return itemPackKg(stockItems.find(s => s.id == document.getElementById('editAddItemSelect').value));
    }
    function updateEditQtlRow() {
        const kg = editAddItemPackKg();
        document.getElementById('editQtlRow').style.display = kg ? 'flex' : 'none';
        document.getElementById('editAddItemQtl').value = '';
        document.getElementById('editQtlHint').textContent = '';
        if (kg) onEditQtyInput();
    }
    function onEditQtyInput() {
        const kg = editAddItemPackKg(); if (!kg) return;
        const q = parseFloat(document.getElementById('editAddItemQty').value) || 0;
        document.getElementById('editAddItemQtl').value = q ? Math.round(q * kg) / 100 : '';
        document.getElementById('editQtlHint').textContent = '';
    }
    function onEditQtlInput() {
        const kg = editAddItemPackKg(); if (!kg) return;
        const qtl = parseFloat(document.getElementById('editAddItemQtl').value) || 0;
        const packs = qtl * 100 / kg;
        const hint = document.getElementById('editQtlHint');
        document.getElementById('editAddItemQty').value = qtl ? Math.round(packs * 1000) / 1000 : '';
        hint.textContent = (qtl && Math.abs(packs - Math.round(packs)) > 0.001) ? 'Not a whole number of packs' : '';
        hint.style.color = 'var(--danger)';
    }

    // Typing in the box above a dropdown narrows it to matching names (and
    // selects the first match), like the type-to-search boxes on Post Voucher.
    function attachSelectSearch(selId, beforeEl, afterPick) {
        const sel = document.getElementById(selId);
        let box = document.getElementById(selId + 'Search');
        if (!box) {
            box = document.createElement('input');
            box.type = 'text'; box.id = selId + 'Search'; box.autocomplete = 'off';
            box.placeholder = 'Type to search\u2026'; box.style.marginBottom = '6px';
            beforeEl.parentNode.insertBefore(box, beforeEl);
            box.addEventListener('input', () => {
                const q = box.value.trim().toLowerCase();
                const keep = sel.value;
                const list = q ? sel._all.filter(o => !o.v || o.t.toLowerCase().includes(q)) : sel._all;
                sel.innerHTML = list.map(o => `<option value="${escapeHtml(o.v)}">${escapeHtml(o.t)}</option>`).join('');
                if (q && list.length > 1) sel.selectedIndex = 1;
                else if (list.some(o => o.v == keep)) sel.value = keep;
                if (afterPick) afterPick();
            });
        }
        box.value = '';
        sel._all = [...sel.options].map(o => ({ v: o.value, t: o.textContent }));
    }

    // Tax Type on the edit screen — same three choices as Post Voucher.
    function editRateMode() {
        const el = document.getElementById('editTaxTypeWrap');
        if (el && el.style.display !== 'none') return document.getElementById('editTaxType').value === 'EXEMPT' ? 'EXEMPT' : 'INCL';
        const txn = transactions.find(t => t.id == document.getElementById('editTxnId').value);
        return (txn && txn.rateMode) || 'INCL';
    }
    function onEditTaxTypeChange() { recomputeEditTotal(); }

    // Moves the Transport expense linked to this purchase to match the box.
    function syncEditTransport(txn, tr) {
        if (!tr) return;
        const linked = transactions.filter(t => t.linkedPurchaseId == txn.id);
        if (tr.amt <= 0) {
            if (linked.length) transactions = transactions.filter(t => t.linkedPurchaseId != txn.id);
            return;
        }
        if (!linked.length) { postTransportExpense(txn, tr.amt, tr.acc); return; }
        const acc = accounts.find(a => a.id == tr.acc);
        const first = linked[0];
        first.grandTotal = tr.amt; first.accountId = acc.id; first.accountName = acc.name; first.date = txn.date;
        first.narration = 'Transport for ' + txn.invNo + (txn.partyName ? ' (' + txn.partyName + ')' : '');
        first.linkedPurchaseNo = txn.invNo;
        transactions = transactions.filter(t => t.linkedPurchaseId != txn.id || t === first);
    }

    function addEditItemRow() {
        const itemId = document.getElementById('editAddItemSelect').value;
        if (!itemId) return alert("Select an item first.");
        const qty = parseFloat(document.getElementById('editAddItemQty').value);
        const rate = parseFloat(document.getElementById('editAddItemRate').value);
        if (isNaN(qty) || qty <= 0) return alert("Enter a valid quantity.");
        if (isNaN(rate) || rate < 0) return alert("Enter a valid rate.");
        const item = stockItems.find(s => s.id == itemId);
        if (!item) return;

        // If this exact item is already a row on this voucher, just add to
        // its quantity instead of creating a confusing duplicate line.
        const existing = editWorkingItems.find(r => r.itemId == itemId);
        if (existing) {
            existing.qty += qty;
        } else {
            editWorkingItems.push({
                rowId: ++editRowIdSeq,
                itemId: item.id, name: item.name, hsn: item.hsn, uom: item.uom, gstRate: item.gstRate,
                qty: qty, inclRate: rate
            });
        }

        document.getElementById('editAddItemSelect').value = '';
        document.getElementById('editAddItemQty').value = '1';
        document.getElementById('editAddItemRate').value = '';
        renderEditItemsList();
        recomputeEditTotal();
    }

    function openEditModal(txnId) {
        if (!isAdmin() && !hasPermission('editVoucher')) { alert("Only an admin, or a user with 'Edit a voucher' turned on, can edit a voucher."); return; }
        const txn = transactions.find(t => t.id == txnId);
        if (!txn) return;
        if (txn.type === 'Journal') {
            alert("Journal entries can't be edited directly yet — delete this one and post a new one instead.");
            return;
        }
        if (POST_EDIT_TYPES.includes(txn.type) && !txn.rawPurchase) { openVoucherForEdit(txn); return; }
        navPushState(closeEditModalUI);
        const adjMode = document.getElementById('editAdjustMode');
        editDiscountAmount = 0;   // never carry a discount between vouchers
        if (adjMode) { adjMode.value = 'none'; onEditAdjustModeChange(); }
        renderLinkedPayments(txn);
        document.getElementById('editTxnId').value = txn.id;
        document.getElementById('editTitle').innerText = `Edit ${txn.invNo}`;
        {   // Coloured type banner + tint, same as Post Voucher
            const modal = document.getElementById('editModal');
            const known = Object.prototype.hasOwnProperty.call(VTYPE_BANNER, txn.type);
            if (known) modal.setAttribute('data-vtype', txn.type); else modal.removeAttribute('data-vtype');
            document.getElementById('editTypeBannerText').innerText = known ? VTYPE_BANNER[txn.type] : (txn.customVoucherTypeName || '');
            document.getElementById('editTypeBanner').style.display = (known || txn.customVoucherTypeName) ? 'flex' : 'none';
        }
        document.getElementById('editDate').value = txn.date;

        // Party dropdown — built as one string and written once. With
        // insertAdjacentHTML called per party, this repopulated the whole
        // list one row at a time on EVERY edit-modal open, regardless of
        // which voucher — the same pattern that caused the GST report to
        // take 65x longer than it needed to; here it's smaller in scale
        // but happens far more often, since it runs on every single edit.
        const pSel = document.getElementById('editParty');
        let pHtml = '<option value="">-- Choose Party --</option>';
        parties.forEach(p => { pHtml += `<option value="${p.id}">${escapeHtml(p.name)} (${p.type})</option>`; });
        pSel.innerHTML = pHtml;
        pSel.value = txn.partyId || '';
        attachSelectSearch('editParty', pSel, updateEditSchemeTick);

        const isCash = (txn.type === 'Payment' || txn.type === 'Receipt' || isCustomNoPartyType(txn.type));
        const isInv = isInventoryType(txn.type);
        document.getElementById('editPartyWrap').style.display = isCustomNoPartyType(txn.type) ? 'none' : 'block';

        document.getElementById('editCashWrap').style.display = isCash ? 'block' : 'none';
        document.getElementById('editItemsWrap').style.display = isInv ? 'block' : 'none';
        document.getElementById('editSubLedgerWrap').style.display = isInv ? 'block' : 'none';
        document.getElementById('editNarrationMainWrap').style.display = isInv ? 'block' : 'none';
        if (isInv) document.getElementById('editNarrationMain').value = txn.narration || '';
        document.getElementById('editInScheme').checked = txn.inScheme !== false;
        updateEditSchemeTick();
        document.getElementById('editTransportWrap').style.display = (txn.deliveryNote) ? 'block' : 'none';
        if (txn.deliveryNote) {
            document.getElementById('editDriverName').value = txn.driverName || '';
            document.getElementById('editDriverPhone').value = txn.driverPhone || '';
            document.getElementById('editVehicleNo').value = txn.vehicleNo || '';
            document.getElementById('editVehicleType').value = txn.vehicleType || '';
        }

        if (!isInv) {
            document.getElementById('editTaxTypeWrap').style.display = 'none';
            document.getElementById('editTransportPaidWrap').style.display = 'none';
            document.getElementById('editTaxSummary').innerText = '';
        }

        if (isInv) {
            // Sub-ledger
            const slSel = document.getElementById('editSubLedger');
            slSel.innerHTML = '<option value="">-- Select Category --</option>';
            subLedgers.forEach(n => slSel.insertAdjacentHTML('beforeend', `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`));
            slSel.value = txn.subLedger || '';

            // Working copy of the line items — lets add/remove work without
            // being tied to fixed array indices (which would break as soon
            // as a row is removed or a new one added).
            editWorkingItems = txn.items.map(it => ({
                rowId: ++editRowIdSeq,
                itemId: it.itemId, name: it.name, hsn: it.hsn, uom: it.uom, gstRate: it.gstRate,
                qty: it.qty, inclRate: it.inclRate,
                enteredQty: it.enteredQty, enteredUnit: it.enteredUnit, enteredRate: it.enteredRate
            }));
            // Snapshot BEFORE any discount/total-override edits this session,
            // so "Reset to item rates" and the discount/total scaling always
            // measure from the voucher's actual saved state, not from
            // whatever the rates have already been scaled to mid-session.
            editWorkingItemsOriginal = editWorkingItems.map(it => ({ rowId: it.rowId, inclRate: it.inclRate }));
            editOriginalTotalSnapshot = editBaseTotal();
            document.getElementById('editDiscount').value = '';
            document.getElementById('editTotalOverride').value = '';
            document.getElementById('editDiscountNote').innerText = '';
            renderEditItemsList();

            // "Add Item" picker — every stock item, current master rate
            // auto-filled as a starting point once one is chosen.
            const addSel = document.getElementById('editAddItemSelect');
            let addHtml = '<option value="">-- Select Item --</option>';
            stockItems.forEach(s => { addHtml += `<option value="${s.id}">${escapeHtml(s.name)} (${escapeHtml(s.uom)})</option>`; });
            addSel.innerHTML = addHtml;
            attachSelectSearch('editAddItemSelect', document.querySelector('#editItemsWrap .ln-add'), onEditAddItemChange);
            document.getElementById('editAddItemQty').value = '1';
            document.getElementById('editAddItemRate').value = '';
            updateEditQtlRow();

            // Tax type (real Sales/Purchase/Raw Purchase invoices only)
            const taxWrap = document.getElementById('editTaxTypeWrap');
            const hasTax = (txn.type === 'Sales' || txn.type === 'Purchase' || txn.type === 'RawPurchase');
            taxWrap.style.display = hasTax ? '' : 'none';
            if (hasTax) document.getElementById('editTaxType').value = txn.taxType || (txn.rateMode === 'EXEMPT' ? 'EXEMPT' : 'INTRA');

            // Transport paid by us (purchases)
            const trWrap = document.getElementById('editTransportPaidWrap');
            const isPur = (txn.type === 'Purchase' || txn.type === 'RawPurchase');
            trWrap.style.display = isPur ? '' : 'none';
            if (isPur) {
                fillTransportAccounts('editTransportAcc');
                const linked = transactions.find(t => t.linkedPurchaseId == txn.id);
                document.getElementById('editTransportAmt').value = linked ? transportOf(txn.id) : '';
                if (linked) document.getElementById('editTransportAcc').value = linked.accountId;
            }
        }

        if (isCash) {
            const aSel = document.getElementById('editAccount');
            aSel.innerHTML = '<option value="">-- Select Account --</option>';
            accounts.forEach(a => aSel.insertAdjacentHTML('beforeend', `<option value="${a.id}">${escapeHtml(a.name)} (${a.type})</option>`));
            aSel.value = txn.accountId || '';
            document.getElementById('editAmount').value = txn.grandTotal;
            document.getElementById('editNarration').value = txn.narration || '';

            const customEditType = customVoucherTypes.find(v => v.id === txn.type);
            const showCategory = !!(customEditType && customEditType.usesCategory === 'yes');
            document.getElementById('editCashCategoryWrap').style.display = showCategory ? 'block' : 'none';
            if (showCategory) {
                const cSel = document.getElementById('editCashCategory');
                cSel.innerHTML = '<option value="">-- Select Category --</option>';
                subLedgers.forEach(n => cSel.insertAdjacentHTML('beforeend', `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`));
                cSel.value = txn.subLedger || '';
            }

            const note = document.getElementById('editRefNote');
            if (isCustomNoPartyType(txn.type)) {
                note.innerHTML = ''; // no-party custom types have no ref-invoice concept
            } else if (txn.refInvoiceId) {
                const inv = transactions.find(t => t.id == txn.refInvoiceId);
                if (inv) {
                    // outstanding excluding THIS voucher
                    const settledOthers = transactions
                        .filter(t => t.refInvoiceId == inv.id && t.id != txn.id)
                        .reduce((a, c) => a + c.grandTotal, 0);
                    const avail = inv.grandTotal - settledOthers;
                    note.innerHTML = `Linked to <strong>${escapeHtml(inv.invNo)}</strong>. Max you can set here: <strong style="color:var(--accent);">\u20B9${avail.toLocaleString('en-IN', {minimumFractionDigits: 2})}</strong>`;
                } else { note.innerHTML = ''; }
            } else {
                note.innerHTML = 'On-account voucher (not linked to a specific invoice).';
            }
        }

        recomputeEditTotal();
        document.getElementById('editModal').style.display = 'flex';
        lockBodyScroll();
    }

    // Lists every payment linked to the invoice being edited, with the
    // running total and balance, so the person can see at a glance whether
    // changing the invoice amount leaves a receipt out of step.
    function renderLinkedPayments(txn) {
        const wrap = document.getElementById('editLinkedPayWrap');
        const list = document.getElementById('editLinkedPayList');
        if (!wrap || !list) return;

        const isInvoice = (txn.type === 'Sales' || txn.type === 'Purchase' || txn.type === 'RawPurchase');
        const linked = isInvoice
            ? transactions.filter(t => t.refInvoiceId == txn.id)
            : [];

        // The row is useful even with no payments yet — that's the case where
        // a credit sale is now being settled for the first time.
        if (!isInvoice) { wrap.style.display = 'none'; return; }
        wrap.style.display = '';

        const paid = linked.reduce((a, c2) => a + (c2.grandTotal || 0), 0);
        const total = txn.grandTotal || 0;
        const due = Math.max(0, total - paid);
        const over = paid > total;

        const rows = linked.map(p => `
            <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; padding:8px 0;">
                <div>
                    <strong style="font-family:'JetBrains Mono',monospace;">\u20B9${(p.grandTotal || 0).toLocaleString('en-IN', {minimumFractionDigits: 2})}</strong>
                    <span style="color:var(--text-muted);"> \u00b7 ${escapeHtml(p.invNo || '')} \u00b7 ${escapeHtml(p.date || '')}</span>
                </div>
                <button type="button" class="btn-inline" style="width:auto;"
                        onclick="editLinkedPayment(${p.id})">Edit</button>
            </div>`).join('');

        // Offer to collect whatever is still outstanding, pre-filled.
        const addRow = document.getElementById('editAddPayRow');
        if (addRow) {
            addRow.style.display = due > 0 ? 'flex' : 'none';
            if (due > 0) {
                const accSel = document.getElementById('editAddPayAccount');
                const opts = accounts.filter(a => a.type === 'Cash' || a.type === 'Bank');
                accSel.innerHTML = opts.map(a =>
                    `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('');
                const preferred = opts.find(a => (a.name || '').toUpperCase() === 'CASH SALE')
                               || opts.find(a => a.type === 'Cash');
                if (preferred) accSel.value = preferred.id;
                // Left blank rather than pre-filled with the full balance —
                // a stray tap on the confirm button used to be enough to
                // record the whole amount due, even for a partial payment.
                // The balance is still shown right above the field, so
                // typing it back in when that's genuinely what came in
                // takes one glance, not a lookup elsewhere.
                document.getElementById('editAddPayAmount').value = '';
                closeAddPayment();
            }
        }

        if (!linked.length) {
            list.innerHTML = `<div style="color:var(--text-muted);">Nothing received yet \u00b7 Balance due: \u20B9${total.toLocaleString('en-IN', {minimumFractionDigits: 2})}</div>`;
            return;
        }

        // The summary sits in its own element so the Add Payment button can
        // sit inline beside it (see #editAddPayRow) rather than on a line of
        // its own underneath.
        list.innerHTML = rows + `
            <div id="editPaySummary" style="margin-top:8px; padding-top:8px;">
                Received: <strong style="font-family:'JetBrains Mono',monospace;">\u20B9${paid.toLocaleString('en-IN', {minimumFractionDigits: 2})}</strong>
                of <strong style="font-family:'JetBrains Mono',monospace;">\u20B9${total.toLocaleString('en-IN', {minimumFractionDigits: 2})}</strong>
                <span style="color:${over ? 'var(--danger)' : 'var(--text-muted)'};">
                    &nbsp;\u00b7&nbsp;${over
                        ? 'Received exceeds the invoice total \u2014 correct a payment below.'
                        : 'Balance due: \u20B9' + due.toLocaleString('en-IN', {minimumFractionDigits: 2})}
                </span>
            </div>`;
    }

    // Jumps from the invoice's edit screen straight into the linked
    // payment's own edit screen, rather than editing it in place: a receipt
    // records money that actually changed hands, so it gets the same
    // deliberate edit path (and audit entry) as any other voucher.
    // The "+" only reveals the fields — it never records anything by itself.
    // Anything scheduled while the payment row is open lives here so it can
    // all be torn down on close. Previously a scroll timer AND a viewport
    // listener both tried to reposition the row — they fought each other
    // (the jitter), and if you cancelled first they still fired afterwards
    // against a row that was no longer there, leaving the modal stuck.
    let addPayCleanup = null;

    // autoFocus defaults to true — tapping "+ Add Payment" yourself is a
    // deliberate action with nothing else competing for attention, so
    // summoning the keyboard immediately feels right there. But when this
    // is triggered automatically right after opening a voucher (tapping an
    // invoice straight from the Invoices list), autoFocus is passed false:
    // the row still appears expanded and ready, but the keyboard doesn't
    // pop up on its own. Auto-focusing there meant the keyboard sliding up,
    // the modal's own entrance animation, and a smooth-scroll to centre the
    // row were all fighting for the screen within the same ~300ms window —
    // which is what read as laggy and stuck. Tapping the amount field
    // yourself brings the keyboard up on its own, once the screen has
    // actually settled.
    function openAddPayment(autoFocus) {
        if (autoFocus === undefined) autoFocus = true;
        // Never stack two sessions: re-opening without closing used to leave
        // the previous listeners attached.
        if (addPayCleanup) addPayCleanup();

        ['editAddPayAmount', 'editAddPayAccount', 'editAddPayConfirm', 'editAddPayCancel']
            .forEach(id => { const el = document.getElementById(id); if (el) el.style.display = ''; });
        const open = document.getElementById('editAddPayOpen');
        if (open) open.style.display = 'none';

        const modalEl = document.getElementById('editModal');
        const amt = document.getElementById('editAddPayAmount');
        if (!modalEl || !amt) return;

        if (!autoFocus) {
            // Just reveal the row, calmly, in place — no keyboard, no
            // padding reservation, no scroll animation to fight with
            // whatever the screen is already doing.
            const row = document.getElementById('editAddPayRow');
            if (row) row.scrollIntoView({ block: 'center', behavior: 'auto' });
            return;
        }

        modalEl.classList.add('kbd-space');

        let timer = null;
        let closed = false;

        // Reserve exactly the keyboard's height, and place the row — both
        // driven by the same handler, so there's only ever one thing moving
        // the view.
        const settle = () => {
            if (closed) return;
            const kb = window.visualViewport
                ? Math.max(0, window.innerHeight - window.visualViewport.height)
                : 0;
            modalEl.style.paddingBottom = (kb ? kb + 24 : 0) + 'px';
            const row = document.getElementById('editAddPayRow');
            if (row) row.scrollIntoView({ block: 'center', behavior: 'smooth' });
        };

        addPayCleanup = () => {
            closed = true;
            if (timer) clearTimeout(timer);
            if (window.visualViewport) window.visualViewport.removeEventListener('resize', settle);
            modalEl.classList.remove('kbd-space');
            modalEl.style.paddingBottom = '';
            addPayCleanup = null;
        };

        amt.focus();
        amt.select();
        // One delayed pass for browsers with no visualViewport; where it does
        // exist, the resize handler takes over once the keyboard settles.
        timer = setTimeout(settle, 320);
        if (window.visualViewport) window.visualViewport.addEventListener('resize', settle);
    }

    function closeAddPayment() {
        if (addPayCleanup) addPayCleanup();
        ['editAddPayAmount', 'editAddPayAccount', 'editAddPayConfirm', 'editAddPayCancel']
            .forEach(id => { const el = document.getElementById(id); if (el) el.style.display = 'none'; });
        const open = document.getElementById('editAddPayOpen');
        if (open) open.style.display = '';
        // Drop focus so the keyboard closes with the row.
        const amt = document.getElementById('editAddPayAmount');
        if (amt) amt.blur();
    }

    // Posts a Receipt/Payment for this invoice, already linked. Same shape
    // as one posted manually with "Against Invoice" filled in — the linkage
    // just can't be forgotten.
    function addPaymentAgainstInvoice() {
        const txn = transactions.find(t => t.id == document.getElementById('editTxnId').value);
        if (!txn) return;
        if (!isAdmin() && !hasPermission('postVouchers')) {
            return alert("Only an admin, or a user with 'Post new vouchers' turned on, can post a voucher.");
        }
        const amt = parseFloat(document.getElementById('editAddPayAmount').value);
        if (isNaN(amt) || amt <= 0) return alert('Enter the amount received.');

        const paidSoFar = transactions
            .filter(t => t.refInvoiceId == txn.id)
            .reduce((a, c2) => a + (c2.grandTotal || 0), 0);
        const due = (txn.grandTotal || 0) - paidSoFar;
        if (amt > due + 0.005) {
            return alert(`That's more than the \u20B9${due.toLocaleString('en-IN', {minimumFractionDigits: 2})} still outstanding on this invoice.`);
        }

        const accId = document.getElementById('editAddPayAccount').value;
        const acc = accounts.find(a => a.id == accId);
        if (!acc) return alert('Choose the Cash/Bank account the money went into.');

        const payType = (txn.type === 'Sales') ? 'Receipt' : 'Payment';
        const today = new Date().toISOString().slice(0, 10);
        const payTxn = {
            id: newId(transactions),
            invNo: nextRefNo(payType, today),
            date: today,
            type: payType,
            accountId: acc.id,
            accountName: acc.name,
            refInvoiceId: txn.id,
            refInvoiceNo: txn.invNo,
            narration: 'Against ' + txn.invNo,
            partyId: txn.partyId,
            partyName: txn.partyName,
            items: [],
            taxable: 0,
            totalTax: 0,
            grandTotal: amt
        };
        transactions.push(payTxn);
        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        syncCloud();
        logAudit('Created', payTxn, 'Added against ' + txn.invNo);
        haptic('success');
        closeAddPayment();
        renderLinkedPayments(txn);
        render();
        showSyncToast('ok', `${payType} posted \u2022 ${payTxn.invNo}`);
    }

    function editLinkedPayment(payId) {
        navPendingAfterBack = () => openEditModal(payId);
        closeEditModal();
    }

    function closeEditModal() { history.back(); }
    function closeEditModalUI() {
        document.getElementById('editModal').style.display = 'none';
        unlockBodyScroll();
    }

    function recomputeEditTotal() {
        const txn = transactions.find(t => t.id == document.getElementById('editTxnId').value);
        if (!txn) return;
        let total = 0;
        if (txn.type === 'Payment' || txn.type === 'Receipt' || isCustomNoPartyType(txn.type)) {
            total = parseFloat(document.getElementById('editAmount').value) || 0;
        } else {
            editWorkingItems.forEach(it => { total += (it.qty || 0) * (it.inclRate || 0); });
            // Discount comes off the total, leaving the line rates alone.
            total = Math.max(0, total - (editDiscountAmount || 0));
        }
        document.getElementById('editTotal').innerText = `\u20B9${total.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
        const sum = document.getElementById('editTaxSummary');
        if (sum) {
            const isCashEdit = (txn.type === 'Payment' || txn.type === 'Receipt' || isCustomNoPartyType(txn.type));
            if (isCashEdit || !editWorkingItems.length) sum.innerText = '';
            else {
                let tx = 0, tt = 0;
                editWorkingItems.forEach(it => { const r = calculateLine(it.inclRate || 0, it.qty || 0, it.gstRate, editRateMode()); tx += r.taxable; tt += r.taxAmount; });
                sum.innerText = `Taxable: \u20B9${money(tx)} | Total Tax: \u20B9${money(tt)}`;
            }
        }
    }

    async function saveEditedVoucher() {
        const txn = transactions.find(t => t.id == document.getElementById('editTxnId').value);
        if (!txn) return;

        const newDate = document.getElementById('editDate').value;
        if (!newDate) return alert("Please choose a date.");
        const noPartyType = isCustomNoPartyType(txn.type);
        const newPartyId = document.getElementById('editParty').value;
        if (!noPartyType && !newPartyId) return alert("Please choose a party.");
        const newParty = parties.find(p => p.id == newPartyId);

        const isCash = (txn.type === 'Payment' || txn.type === 'Receipt' || noPartyType);
        const isPurchaseEdit = (txn.type === 'Purchase' || txn.type === 'RawPurchase');
        const editTr = isPurchaseEdit ? readTransport('editTransportAmt', 'editTransportAcc') : null;
        if (isPurchaseEdit && !editTr) return;

        if (isCash) {
            const amount = parseFloat(document.getElementById('editAmount').value);
            if (isNaN(amount) || amount <= 0) return alert("Enter a valid amount.");
            const accountId = document.getElementById('editAccount').value;
            if (!accountId) return alert("Select an account.");

            const customEditType = customVoucherTypes.find(v => v.id === txn.type);
            const requiresCategory = !!(customEditType && customEditType.usesCategory === 'yes');
            const category = requiresCategory ? document.getElementById('editCashCategory').value : '';
            if (requiresCategory && !category) return alert("Please select a category.");

            // Validate against linked invoice outstanding (excluding this voucher)
            // — only meaningful for real Payment/Receipt, never for a
            // no-party custom type, which has no ref-invoice concept.
            if (!noPartyType && txn.refInvoiceId) {
                const inv = transactions.find(t => t.id == txn.refInvoiceId);
                if (inv) {
                    const settledOthers = transactions
                        .filter(t => t.refInvoiceId == inv.id && t.id != txn.id)
                        .reduce((a, c) => a + c.grandTotal, 0);
                    const avail = inv.grandTotal - settledOthers;
                    if (amount > avail + 0.001) {
                        return alert(`Amount exceeds available \u20B9${avail.toLocaleString('en-IN', {minimumFractionDigits: 2})} on ${inv.invNo}.`);
                    }
                }
            }

            const accObj = accounts.find(a => a.id == accountId);
            txn.date = newDate;
            if (!noPartyType) {
                txn.partyId = newParty.id;
                txn.partyName = newParty.name;
            }
            txn.accountId = accountId;
            txn.accountName = accObj ? accObj.name : '';
            txn.narration = document.getElementById('editNarration').value.trim();
            txn.grandTotal = amount;
            if (requiresCategory) txn.subLedger = category;

            localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
            syncCloud();
            finishEdit(txn);
            return;
        }

        // ---- Inventory voucher (Sales/Purchase/Optional) ----
        if (editWorkingItems.length === 0) return alert("Add at least one item before saving.");
        if (editWorkingItems.some(l => !(l.qty > 0))) return alert("Quantities must be greater than zero.");
        if (editWorkingItems.some(l => !(l.inclRate >= 0))) return alert("Rates must be zero or more.");

        // If this is a real Sales/Purchase/RawPurchase that has payments linked, changing the
        // total could break settlements — guard it.
        if ((txn.type === 'Sales' || txn.type === 'Purchase' || txn.type === 'RawPurchase')) {
            const linked = transactions.some(t => t.refInvoiceId == txn.id);
            let gt = 0; editWorkingItems.forEach(l => gt += l.qty * l.inclRate);
            const alreadySettled = transactions.filter(t => t.refInvoiceId == txn.id).reduce((a,c)=>a+c.grandTotal,0);
            if (linked && gt < alreadySettled - 0.001) {
                return alert(`New total \u20B9${gt.toLocaleString('en-IN', {minimumFractionDigits: 2})} is less than \u20B9${alreadySettled.toLocaleString('en-IN', {minimumFractionDigits: 2})} already settled by linked payments. Adjust or delete those first.`);
            }
        }

        // Reverse OLD stock effect, based on the voucher's original items
        // (before this edit) — unaffected by any add/remove done just now.
        const dir = stockDirection(txn.type);
        if (affectsMainStock(txn.type)) {
            txn.items.forEach(line => {
                const item = stockItems.find(s => s.id == line.itemId);
                if (item) item.qty += dir * line.qty; // undo: +qty if it had reduced stock, -qty if it had increased it
            });
        }

        // Build the NEW items array fresh from the working copy — this is
        // what makes added/removed rows actually take effect, unlike the
        // old fixed-index qty/rate-only update.
        // calculateLine already zeroes tax out for EXEMPT-mode vouchers
        // (optional/delivery-note/GST-exempt custom types), so every voucher
        // can go through the same taxable/tax/lineTotal computation here.
        const taxTypeShown = document.getElementById('editTaxTypeWrap').style.display !== 'none';
        const saveRateMode = taxTypeShown ? editRateMode() : (txn.rateMode || 'INCL');
        let totalTaxable = 0, totalTax = 0, grandTotal = 0;
        const newItemsArr = editWorkingItems.map(row => {
            const tax = calculateLine(row.inclRate, row.qty, row.gstRate, saveRateMode);
            totalTaxable += tax.taxable;
            totalTax += tax.taxAmount;
            grandTotal += tax.lineTotal;
            const line = {
                itemId: row.itemId, name: row.name, hsn: row.hsn, uom: row.uom, gstRate: row.gstRate,
                qty: row.qty, inclRate: row.inclRate,
                taxable: tax.taxable, taxAmount: tax.taxAmount, lineTotal: tax.lineTotal
            };
            // Carry through the Raw Purchase "entered as X Bags" display
            // metadata if this row still has it (see Raw Purchase entry) —
            // purely cosmetic, only used by that report.
            if (row.enteredQty != null) {
                line.enteredQty = row.enteredQty; line.enteredUnit = row.enteredUnit; line.enteredRate = row.enteredRate;
            }
            return line;
        });

        // Stock check on save — Sales only, matching the same rule new
        // Sales vouchers already follow: going below available stock is
        // allowed, but only after an explicit confirm, and only for Sales.
        // Every other stock-reducing type edited here (Optional Sales,
        // custom stock-out types, etc.) keeps the original hard block.
        if (dir === 1) {
            const isSalesEdit = (txn.type === 'Sales');
            const shortages = [];
            for (const line of newItemsArr) {
                const item = stockItems.find(s => s.id == line.itemId);
                const available = item ? item.qty : 0;
                if (item && available < line.qty) shortages.push({ line, available });
            }
            if (shortages.length > 0) {
                if (isSalesEdit) {
                    const msg = shortages.map(s => `${s.line.name}: only ${s.available} in stock, this line needs ${s.line.qty}`).join('\n');
                    const proceed = await confirmAsync(`This edit goes below available stock:\n\n${msg}\n\nSave anyway? Stock will show negative until you purchase more.`);
                    if (!proceed) {
                        stockItems = JSON.parse(localStorage.getItem('tally_mob_stock')); // rollback the reversal done above
                        return;
                    }
                } else {
                    // rollback the reversal we did above before aborting
                    stockItems = JSON.parse(localStorage.getItem('tally_mob_stock'));
                    return alert(`Not enough stock for ${shortages[0].line.name}. Available after other entries: ${shortages[0].available}.`);
                }
            }
        }

        // Apply new stock effect
        if (affectsMainStock(txn.type)) {
            newItemsArr.forEach(line => {
                const item = stockItems.find(s => s.id == line.itemId);
                if (item) item.qty -= dir * line.qty; // opposite of the undo above
            });
            localStorage.setItem('tally_mob_stock', JSON.stringify(stockItems));
            syncCloud();
        }

        // A raw purchase keeps its quintals (rawQtl) for the lot; follow the edited quantity.
        if (txn.rawPurchase && Number(txn.rawQtl) > 0) {
            const oldQty = (txn.items || []).reduce((a, l) => a + (Number(l.qty) || 0), 0);
            const newQty = newItemsArr.reduce((a, l) => a + (Number(l.qty) || 0), 0);
            if (oldQty > 0 && newQty > 0) txn.rawQtl = Math.round(txn.rawQtl * newQty / oldQty * 1000) / 1000;
        }
        if (taxTypeShown) { txn.taxType = document.getElementById('editTaxType').value; txn.rateMode = saveRateMode; }
        txn.items = newItemsArr;
        txn.date = newDate;
        txn.partyId = newParty.id;
        txn.partyName = newParty.name;
        txn.subLedger = document.getElementById('editSubLedger').value || '';
        txn.narration = document.getElementById('editNarrationMain').value.trim();
        if (txn.type === 'Sales' && newParty && dsIsDealer(newParty.id)) txn.inScheme = document.getElementById('editInScheme').checked;
        else delete txn.inScheme;
        // Discount is stored on the voucher and taken off the total. Line
        // rates and per-line taxable/tax values stay exactly as entered, so
        // the invoice shows the prices the customer was actually quoted.
        const discAmt = Math.max(0, editDiscountAmount || 0);
        txn.discount = discAmt > 0 ? discAmt : null;
        txn.taxable = totalTaxable;
        txn.totalTax = totalTax;
        txn.grandTotal = Math.max(0, grandTotal - discAmt);
        if (txn.deliveryNote) {
            txn.driverName = document.getElementById('editDriverName').value.trim();
            txn.driverPhone = document.getElementById('editDriverPhone').value.trim();
            txn.vehicleNo = document.getElementById('editVehicleNo').value.trim();
            txn.vehicleType = document.getElementById('editVehicleType').value.trim();
        }

        syncEditTransport(txn, editTr);
        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        syncCloud();
        finishEdit(txn);
    }

    // After any successful edit, refresh whatever views are open.
    // Every edit path funnels through here, so it's the one place that
    // reliably catches an edit having been committed.
    function finishEdit(txn) {
        logAudit('Edited', txn);
        // The success alert is deferred until AFTER the modal's back has
        // actually completed. closeEditModal() calls history.back(), which
        // is asynchronous \u2014 but window.alert() is overridden to push its
        // own history entry, so calling it immediately raced the back:
        // the push could land first, leaving the history stack out of step
        // and the next Back tap popping the wrong entry (or appearing to do
        // nothing at all). navPendingAfterBack already exists for exactly
        // this "close this, then do that" ordering.
        navPendingAfterBack = () => { alert(`${txn.invNo} updated.`); };
        closeEditModal();
        render();
        if (typeof renderOptional === 'function' && txn.optional) renderOptional();
        // refresh any open list panels
        const openPanels = document.querySelectorAll('.panel.active');
        openPanels.forEach(p => {
            if (p.id === 'panelPayments') renderCashList('Payment');
            if (p.id === 'panelReceipts') renderCashList('Receipt');
            if (p.id === 'panelOptional') renderOptional();
            if (p.id === 'panelSubLedgerReport') renderSubLedgerReport();
            if (p.id === 'panelSalesStatement') renderSalesStatement();
            if (p.id === 'panelDeliveryNotes') renderDeliveryNotes();
            if (p.id === 'panelCashReport') renderCashReport();
            if (p.id === 'panelCustomVoucherList') renderCustomVoucherList();
            if (p.id === 'panelVoucherTypes') renderVoucherTypes();
        });
        // refresh open ledger statement — only if the ledger panel is
        // genuinely the one on screen right now. ledgerPrintArea's display
        // style stays 'block' even once another panel has opened on top of
        // it, so checking that alone would yank the person back to the
        // ledger they've since navigated away from (openLedgerStatement()
        // jumps to panelLedger whenever it isn't already the active panel).
        if (document.getElementById('ledgerPrintArea').style.display === 'block' && typeof lastLedger !== 'undefined' && lastLedger
            && document.getElementById('panelLedger').classList.contains('active')) {
            openLedgerStatement(lastLedger.kind, lastLedger.id);
        }
        // (success alert is fired by navPendingAfterBack above, once the
        // modal has genuinely closed)
    }

    async function deleteTransaction(txnId) {
        if (!isAdmin() && !hasPermission('deleteVoucher')) return alert("Only an admin, or a user with 'Delete a voucher' turned on, can delete a voucher.");
        const txnIndex = transactions.findIndex(t => t.id == txnId);
        if (txnIndex === -1) return;
        const txn = transactions[txnIndex];

        // Block deleting a Sales/Purchase/RawPurchase invoice that has payments linked to it
        if (txn.type === 'Sales' || txn.type === 'Purchase' || txn.type === 'RawPurchase') {
            const linked = transactions.some(t => t.refInvoiceId == txn.id);
            if (linked) return alert(`Cannot delete ${txn.invNo}: there are Payment/Receipt entries linked to it. Delete those first.`);
        }

        if (!(await confirmAsync(`Are you sure you want to delete ${txn.invNo}? Stock will be updated accordingly.` + (transportOf(txn.id) > 0 ? `\n\nIts transport expense of \u20B9${money(transportOf(txn.id))} will also be deleted.` : '')))) return;
        logAudit('Deleted', txn);

        (txn.items || []).forEach(line => {
            const item = stockItems.find(s => s.id == line.itemId);
            if (!item) return;
            if (txn.type === 'Sales') item.qty += line.qty;
            else if (txn.type === 'Purchase' || txn.type === 'RawPurchase') item.qty -= line.qty;
            else if (txn.customVoucherTypeId) {
                const vt = customVoucherTypes.find(v => v.id === txn.customVoucherTypeId);
                if (vt && vt.stockEffect === 'out') item.qty += line.qty;      // undo the reduction
                else if (vt && vt.stockEffect === 'in') item.qty -= line.qty; // undo the increase
            }
        });
        localStorage.setItem('tally_mob_stock', JSON.stringify(stockItems));
        syncCloud();

        transactions.splice(txnIndex, 1);
        transactions = transactions.filter(t => t.linkedPurchaseId != txn.id);   // its transport expense goes with it
        renumberSeriesAfterDelete(txn);
        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        syncCloud();
        render();
        
        document.getElementById('ledgerPrintArea').style.display = 'none';
    }

    async function deleteItem(itemId) {
        if (!isAdmin() && !hasPermission('deleteItem')) return alert("Only an admin, or a user with 'Delete a stock item' turned on, can delete a stock item.");
        const item = stockItems.find(s => s.id == itemId);
        if (!item) return;

        if (item.qty !== 0) return alert("Cannot delete item with active stock balance!");

        if (await confirmAsync(`Delete stock item "${item.name}"?`)) {
            stockItems = stockItems.filter(s => s.id != itemId);
            localStorage.setItem('tally_mob_stock', JSON.stringify(stockItems));
            syncCloud();
            render();
        }
    }
  
    // ---- Payments / Receipts lists with period filter ----
    function onPeriodChange(kind) {
        const isPay = kind === 'Payment';
        const sel = document.getElementById(isPay ? 'payPeriod' : 'rcptPeriod').value;
        document.getElementById(isPay ? 'payCustomWrap' : 'rcptCustomWrap').style.display =
            (sel === 'custom') ? 'block' : 'none';
        renderCashList(kind);
    }

    // Returns {from, to} Date bounds (inclusive) for the chosen preset, or null for all.
    // Local-timezone-safe YYYY-MM-DD (avoids the UTC day-shift that
    // toISOString() can cause for date-only comparisons).
    function dateToYMD(d) {
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    function periodRange(preset, fromStr, toStr) {
        const now = new Date();
        if (preset === 'all') return null;
        if (preset === 'thisMonth') {
            return { from: new Date(now.getFullYear(), now.getMonth(), 1),
                     to: new Date(now.getFullYear(), now.getMonth() + 1, 0) };
        }
        if (preset === 'lastMonth') {
            return { from: new Date(now.getFullYear(), now.getMonth() - 1, 1),
                     to: new Date(now.getFullYear(), now.getMonth(), 0) };
        }
        if (preset === 'thisYear') {
            // Financial year Apr 1 - Mar 31 (Indian convention), following
            // whichever Financial Year is currently active (chosen at
            // login / the header FY badge) rather than always "today".
            const y = Number(localStorage.getItem(ACTIVE_FY_KEY)) || currentFinancialYearStart();
            return { from: new Date(y, 3, 1), to: new Date(y + 1, 2, 31) };
        }
        if (preset === 'custom') {
            const f = fromStr ? new Date(fromStr) : null;
            const t = toStr ? new Date(toStr) : null;
            return { from: f, to: t };
        }
        return null;
    }

    function inRange(dateStr, range) {
        if (!range) return true;
        // Parse at local NOON, not bare "YYYY-MM-DD". A bare date string is
        // parsed as UTC midnight, which lands on the PREVIOUS day once
        // converted to a local time behind UTC — silently dropping
        // start-of-period vouchers out of a report. Noon is far enough from
        // both midnights that no timezone can shift the day, and it matches
        // what financialYearLabel() already does.
        const d = new Date(dateStr + 'T12:00:00');
        if (isNaN(d)) return true; // unparseable date — don't hide the row
        if (range.from && d < new Date(range.from.getFullYear(), range.from.getMonth(), range.from.getDate())) return false;
        if (range.to && d > new Date(range.to.getFullYear(), range.to.getMonth(), range.to.getDate(), 23, 59, 59)) return false;
        return true;
    }

    let paymentsRowOrder = [];
    let receiptsRowOrder = [];
    function renderCashList(kind) {
        const isPay = kind === 'Payment';
        const listKey = isPay ? 'payments' : 'receipts';
        clearSelection(listKey);
        const preset = document.getElementById(isPay ? 'payPeriod' : 'rcptPeriod').value;
        const fromStr = document.getElementById(isPay ? 'payFrom' : 'rcptFrom').value;
        const toStr = document.getElementById(isPay ? 'payTo' : 'rcptTo').value;
        const range = periodRange(preset, fromStr, toStr);

        const rows = sortByDate(
            transactions.filter(t => t.type === kind && inRange(t.date, range)),
            listKey
        );

        const body = document.getElementById(isPay ? 'paymentsBody' : 'receiptsBody');
        body.innerHTML = '';
        let total = 0;

        if (rows.length === 0) {
            body.innerHTML = `<tr><td colspan="8" style="text-align:center; color:var(--text-muted);">No ${kind.toLowerCase()}s in this period.</td></tr>`;
        } else {
            if (isPay) paymentsRowOrder = rows.map(t => t.id); else receiptsRowOrder = rows.map(t => t.id);
            rows.forEach(t => { total += t.grandTotal; }); // full-set total, independent of which page is showing
            const pageRows = paginateRows(listKey, rows);
            pageRows.forEach(t => {
                const ref = t.refInvoiceNo
                    ? `<span style="color:var(--accent);">${escapeHtml(t.refInvoiceNo)}</span>`
                    : '<span style="color:var(--text-muted);">On Account</span>';
                // Ref No opens the Payment/Receipt voucher itself. Against
                // Invoice opens the sale/purchase invoice it's settling, if
                // any — same distinction as Purchase/Sales reports.
                const openId = t.id;
                const invOpenId = t.refInvoiceId || t.id;
                body.insertAdjacentHTML('beforeend', `
                    <tr style="cursor:pointer;" title="Open ${kind.toLowerCase()}">
                        <td class="no-print" data-select-col="${listKey}" style="display:none;" onclick="event.stopPropagation();">
                            <input type="checkbox" data-select-key="${listKey}" data-select-id="${t.id}" onchange="toggleRowSelection('${listKey}', ${t.id}, this.checked)">
                        </td>
                        <td onclick="printInvoice(${openId})">${t.date}</td>
                        <td onclick="printInvoice(${openId})">${escapeHtml(t.invNo)}</td>
                        <td style="color:var(--accent); text-decoration:underline;" onclick="event.stopPropagation(); openPartyLedgerFromReport(${t.partyId})" title="Open party ledger">${escapeHtml(t.partyName)}</td>
                        <td onclick="printInvoice(${openId})">${escapeHtml(t.accountName || 'Cash')}</td>
                        <td onclick="printInvoice(${invOpenId})">${ref}</td>
                        <td onclick="printInvoice(${openId})" style="font-weight:bold;">\u20B9${money(t.grandTotal)}</td>
                        <td style="display:flex; gap:6px;"><button onclick="event.stopPropagation(); deleteTransaction(${t.id})" class="btn-danger" style="padding:4px 10px; font-size:0.72rem;">Delete</button></td>
                    </tr>
                `);
            });
        }

        renderPaginationControls(listKey, rows.length, () => renderCashList(kind));
        document.getElementById(isPay ? 'payPeriodTotal' : 'rcptPeriodTotal').innerText =
            `\u20B9${total.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
    }

    // ---- Payments & Receipts Report (Reports tile): ref no + inventory ----
    function onCrPeriodChange() {
        const sel = document.getElementById('crPeriod').value;
        document.getElementById('crCustomWrap').style.display = (sel === 'custom') ? 'block' : 'none';
        renderCashReport();
    }

    function renderCashReport() {
        // Keep the account filter's option list current (accounts can be
        // added/renamed at any time).
        const accSel = document.getElementById('crAccount');
        const prevAccSel = accSel.value;
        accSel.innerHTML = '<option value="all">All Accounts</option><option value="group:Cash">All Cash Accounts</option><option value="group:Bank">All Bank Accounts</option>';
        accounts.forEach(a => {
            accSel.insertAdjacentHTML('beforeend', `<option value="${a.id}">${escapeHtml(a.name)} (${escapeHtml(a.type)})</option>`);
        });
        if ([...accSel.options].some(o => o.value === prevAccSel)) accSel.value = prevAccSel;

        // Live balance strip — every Cash account and every Bank account
        // shown separately, so the two are never lumped into one figure.
        const stripEl = document.getElementById('crBalanceStrip');
        const cashAccts = accounts.filter(a => a.type === 'Cash');
        const bankAccts = accounts.filter(a => a.type === 'Bank');
        let stripHtml = '';
        cashAccts.forEach(a => {
            stripHtml += `<div class="summary-card" style="cursor:default;"><div>Cash: ${escapeHtml(a.name)}</div><div style="color:var(--success);">\u20B9${accountBalance(a.id).toLocaleString('en-IN', {minimumFractionDigits: 2})}</div></div>`;
        });
        bankAccts.forEach(a => {
            stripHtml += `<div class="summary-card" style="cursor:default;"><div>Bank: ${escapeHtml(a.name)}</div><div style="color:var(--accent);">\u20B9${accountBalance(a.id).toLocaleString('en-IN', {minimumFractionDigits: 2})}</div></div>`;
        });
        stripEl.innerHTML = stripHtml || '<div class="summary-card" style="cursor:default;"><div>No Cash/Bank accounts yet</div><div style="color:var(--text-muted);">Add one under Accounts</div></div>';

        const typeFilter = document.getElementById('crType').value;
        const accFilter = accSel.value;
        const range = periodRange(document.getElementById('crPeriod').value,
                                  document.getElementById('crFrom').value,
                                  document.getElementById('crTo').value);

        const rows = sortByDate(transactions
            .filter(t => (t.type === 'Payment' || t.type === 'Receipt'))
            .filter(t => typeFilter === 'both' || t.type === typeFilter)
            .filter(t => {
                if (accFilter === 'all') return true;
                if (accFilter === 'group:Cash') return cashAccts.some(a => a.id == t.accountId);
                if (accFilter === 'group:Bank') return bankAccts.some(a => a.id == t.accountId);
                return t.accountId == accFilter;
            })
            .filter(t => inRange(t.date, range)), 'cashReport');

        const body = document.getElementById('cashReportBody');
        body.innerHTML = '';
        let receiptsTotal = 0, paymentsTotal = 0;

        if (rows.length === 0) {
            body.innerHTML = '<tr><td colspan="8" style="text-align:center; color:var(--text-muted);">No payments or receipts in this period.</td></tr>';
        } else {
            rows.forEach(t => {
                if (t.type === 'Receipt') receiptsTotal += t.grandTotal;
                else paymentsTotal += t.grandTotal;

                const ref = t.refInvoiceNo
                    ? `<span style="color:var(--accent);">${escapeHtml(t.refInvoiceNo)}</span>`
                    : '<span style="color:var(--text-muted);">On Account</span>';

                // Pull inventory detail from the linked invoice, if any.
                let inventoryHtml = '<span style="color:var(--text-muted);">&mdash;</span>';
                const linkedInv = t.refInvoiceId ? transactions.find(x => x.id == t.refInvoiceId) : null;
                if (linkedInv && linkedInv.items && linkedInv.items.length) {
                    inventoryHtml = linkedInv.items.map(it =>
                        `${escapeHtml(it.name)} (${it.qty} ${escapeHtml(it.uom)})`
                    ).join(', ');
                }

                // Ref No opens the Payment/Receipt voucher itself. Against
                // Invoice opens the sale/purchase invoice it's settling, if
                // any — same distinction as Purchase/Sales reports.
                const openId = t.id;
                const invOpenId = t.refInvoiceId || t.id;
                const typeColor = t.type === 'Receipt' ? 'var(--success)' : 'var(--danger)';

                body.insertAdjacentHTML('beforeend', `
                    <tr style="cursor:pointer;" title="Open voucher">
                        <td onclick="printInvoice(${openId})">${t.date}</td>
                        <td onclick="printInvoice(${openId})" style="color:${typeColor}; font-weight:bold;">${t.type}</td>
                        <td onclick="printInvoice(${openId})">${escapeHtml(t.invNo)}</td>
                        <td style="color:var(--accent); text-decoration:underline;" onclick="event.stopPropagation(); openPartyLedgerFromReport(${t.partyId})" title="Open party ledger">${escapeHtml(t.partyName)}</td>
                        <td onclick="printInvoice(${openId})">${escapeHtml(t.accountName || 'Cash')}</td>
                        <td onclick="printInvoice(${invOpenId})">${ref}</td>
                        <td onclick="printInvoice(${invOpenId})" style="white-space:normal; max-width:260px;">${inventoryHtml}</td>
                        <td onclick="printInvoice(${openId})" style="font-weight:bold;">\u20B9${money(t.grandTotal)}</td>
                    </tr>
                `);
            });
        }

        document.getElementById('crReceiptsTotal').innerText =
            `\u20B9${receiptsTotal.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
        document.getElementById('crPaymentsTotal').innerText =
            `\u20B9${paymentsTotal.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
    }


    // ---- Sub-Ledger Report (sales & purchases by category) ----
    function onSlPeriodChange() {
        const sel = document.getElementById('slPeriod').value;
        document.getElementById('slCustomWrap').style.display = (sel === 'custom') ? 'block' : 'none';
        renderSubLedgerReport();
    }

    function renderSubLedgerReport() {
        const preset = document.getElementById('slPeriod').value;
        const fromStr = document.getElementById('slFrom').value;
        const toStr = document.getElementById('slTo').value;
        const range = periodRange(preset, fromStr, toStr);

        // Aggregate sales & purchases per category. Optional vouchers are
        // included here (tagged by their category) since this is a category
        // report, not the main books; their value uses grandTotal.
        const tally = {};   // name -> { sales, purch }
        const ensure = n => { if (!tally[n]) tally[n] = { sales: 0, purch: 0 }; return tally[n]; };

        // Seed known categories so they always show, even at zero.
        subLedgers.forEach(n => ensure(n));

        transactions.forEach(t => {
            if (!inRange(t.date, range)) return;
            const isSale = (t.type === 'Sales' || t.type === 'OptionalSales');
            const isPurch = (t.type === 'Purchase' || t.type === 'OptionalPurchase');
            if (!isSale && !isPurch) return;
            const name = t.subLedger && t.subLedger.trim() ? t.subLedger : 'Uncategorized';
            const bucket = ensure(name);
            if (isSale) bucket.sales += t.grandTotal;
            else bucket.purch += t.grandTotal;
        });

        const body = document.getElementById('subLedgerReportBody');
        body.innerHTML = '';
        let totSales = 0, totPurch = 0;

        // Sort: named categories first (by name), Uncategorized last.
        const names = Object.keys(tally).sort((a, b) => {
            if (a === 'Uncategorized') return 1;
            if (b === 'Uncategorized') return -1;
            return a.localeCompare(b);
        });

        let anyRows = false;
        names.forEach(name => {
            const { sales, purch } = tally[name];
            // Skip zero rows that are Uncategorized (keep seeded categories visible)
            if (name === 'Uncategorized' && sales === 0 && purch === 0) return;
            anyRows = true;
            totSales += sales; totPurch += purch;
            const net = sales - purch;
            const netColor = net > 0 ? 'var(--success)' : net < 0 ? 'var(--danger)' : 'var(--text-muted)';
            body.insertAdjacentHTML('beforeend', `
                <tr style="cursor:pointer;" onclick="openCategoryDetail('${escapeHtml(name)}')" title="Open category detail">
                    <td><strong>${escapeHtml(name)}</strong></td>
                    <td style="color:var(--success);">\u20B9${sales.toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>
                    <td style="color:var(--pink);">\u20B9${purch.toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>
                    <td style="color:${netColor}; font-weight:bold;">\u20B9${net.toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>
                </tr>
            `);
        });

        if (!anyRows) {
            body.innerHTML = '<tr><td colspan="4" style="text-align:center; color:var(--text-muted);">No sales or purchases in this period.</td></tr>';
        }

        document.getElementById('slTotalSales').innerText = `\u20B9${totSales.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
        document.getElementById('slTotalPurch').innerText = `\u20B9${totPurch.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
    }

    // Drill into one sub-ledger category: every sale/purchase (incl. optional)
    // tagged with it, each with its inventory line items shown inline.
    let currentCategoryDetail = null;

    let categoryDetailRowOrder = [];
    function openCategoryDetail(name) {
        clearSelection('categoryDetail');
        currentCategoryDetail = name;
        document.getElementById('catDetailTitle').innerText = `Category: ${name}`;
        const body = document.getElementById('categoryDetailBody');
        body.innerHTML = '';

        const rows = sortByDate(transactions.filter(t => {
            const isSale = (t.type === 'Sales' || t.type === 'OptionalSales');
            const isPurch = (t.type === 'Purchase' || t.type === 'OptionalPurchase');
            if (!isSale && !isPurch) return false;
            const cat = t.subLedger && t.subLedger.trim() ? t.subLedger : 'Uncategorized';
            return cat === name;
        }), 'categoryDetail');

        let salesTotal = 0, purchTotal = 0;

        if (rows.length === 0) {
            body.innerHTML = '<tr><td colspan="7" style="text-align:center; color:var(--text-muted);">No transactions in this category yet.</td></tr>';
        } else {
            categoryDetailRowOrder = rows.map(t => t.id);
            rows.forEach(t => {
                const isSaleType = (t.type === 'Sales' || t.type === 'OptionalSales');
                if (isSaleType) salesTotal += t.grandTotal; else purchTotal += t.grandTotal;
                const itemList = (t.items || []).map(it => `${escapeHtml(it.name || 'Item')} (${it.qty || 0} ${escapeHtml(it.uom || '')} @ \u20B9${(typeof it.inclRate === 'number' ? it.inclRate : 0).toLocaleString('en-IN', {minimumFractionDigits: 2})})`).join(', ');
                const typeColor = isSaleType ? 'var(--success)' : 'var(--pink)';
                body.insertAdjacentHTML('beforeend', `
                    <tr onclick="printInvoice(${t.id})" style="cursor:pointer;" title="Open invoice">
                        <td class="no-print" data-select-col="categoryDetail" style="display:none;" onclick="event.stopPropagation();">
                            <input type="checkbox" data-select-key="categoryDetail" data-select-id="${t.id}" onchange="toggleRowSelection('categoryDetail', ${t.id}, this.checked)">
                        </td>
                        <td>${t.date}</td>
                        <td style="color:${typeColor}; font-weight:bold;">${t.type}</td>
                        <td>${escapeHtml(t.invNo)}</td>
                        <td style="color:var(--accent); text-decoration:underline;" onclick="event.stopPropagation(); openPartyLedgerFromReport(${t.partyId})" title="Open party ledger">${escapeHtml(t.partyName)}</td>
                        <td style="white-space:normal; max-width:280px;">${itemList}</td>
                        <td style="font-weight:bold;">\u20B9${money(t.grandTotal)}</td>
                    </tr>
                `);
            });
        }

        document.getElementById('catSalesTotal').innerText = `\u20B9${salesTotal.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
        document.getElementById('catPurchTotal').innerText = `\u20B9${purchTotal.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
        openPanel('panelCategoryDetail');
    }

    // ---- Sales Statement (all sales, by period) ----
    function onSalesPeriodChange() {
        const sel = document.getElementById('salesPeriod').value;
        document.getElementById('salesCustomWrap').style.display = (sel === 'custom') ? 'block' : 'none';
        renderSalesStatement();
    }

    let salesStatementRowOrder = [];
    function renderSalesStatement() {
        clearSelection('salesStatement');
        const range = periodRange(document.getElementById('salesPeriod').value,
                                  document.getElementById('salesFrom').value,
                                  document.getElementById('salesTo').value);
        const rows = sortByDate(
            transactions.filter(t => t.type === 'Sales' && inRange(t.date, range)),
            'salesStatement'
        );

        const body = document.getElementById('salesStatementBody');
        body.innerHTML = '';
        let total = 0;

        if (rows.length === 0) {
            body.innerHTML = '<tr><td colspan="10" style="text-align:center; color:var(--text-muted);">No sales in this period.</td></tr>';
        } else {
            salesStatementRowOrder = rows.map(t => t.id);
            rows.forEach(t => { total += t.grandTotal; }); // full-set total, independent of which page is showing
            const pageRows = paginateRows('salesStatement', rows);
            pageRows.forEach(t => {
                const cat = t.subLedger
                    ? `<span style="color:var(--violet); text-decoration:underline; cursor:pointer;" onclick="event.stopPropagation(); openCategoryDetail('${escapeHtml(t.subLedger)}')" title="Open category detail">${escapeHtml(t.subLedger)}</span>`
                    : '<span style="color:var(--text-muted);">&mdash;</span>';
                const itemsDetail = (t.items && t.items.length)
                    ? t.items.map(it => `<div class="item-detail-line">${escapeHtml(it.name)}: ${it.qty}${it.uom ? ' ' + escapeHtml(it.uom) : ''} @ \u20B9${(it.inclRate || 0).toLocaleString('en-IN', {minimumFractionDigits: 2})}</div>`).join('')
                    : '<span style="color:var(--text-muted);">&mdash;</span>';
                const narrCell = t.narration
                    ? `<span style="font-style:italic;">${escapeHtml(t.narration)}</span>`
                    : '<span style="color:var(--text-muted);">&mdash;</span>';
                body.insertAdjacentHTML('beforeend', `
                    <tr style="cursor:pointer;">
                        <td class="no-print" data-select-col="salesStatement" style="display:none;" onclick="event.stopPropagation();">
                            <input type="checkbox" data-select-key="salesStatement" data-select-id="${t.id}" onchange="toggleRowSelection('salesStatement', ${t.id}, this.checked)">
                        </td>
                        <td onclick="printInvoice(${t.id})">${t.date}</td>
                        <td onclick="printInvoice(${t.id})">${escapeHtml(t.invNo)}</td>
                        <td style="color:var(--accent); text-decoration:underline;" onclick="event.stopPropagation(); openPartyLedgerFromReport(${t.partyId})" title="Open party ledger">${escapeHtml(t.partyName)}</td>
                        <td onclick="printInvoice(${t.id})">${cat}</td>
                        <td onclick="printInvoice(${t.id})">${itemsDetail}</td>
                        <td onclick="printInvoice(${t.id})">${narrCell}</td>
                        <td onclick="printInvoice(${t.id})">\u20B9${money(t.taxable)}</td>
                        <td onclick="printInvoice(${t.id})">\u20B9${money(t.totalTax)}</td>
                        <td onclick="printInvoice(${t.id})" style="font-weight:bold;">\u20B9${money(t.grandTotal)}</td>
                        <td class="no-print" style="display:flex; gap:6px;">
                            <button onclick="event.stopPropagation(); deleteVoucherSmart(${t.id})" class="btn-danger" style="padding:3px 9px; font-size:0.7rem;">Delete</button>
                        </td>
                    </tr>
                `);
            });
        }
        renderPaginationControls('salesStatement', rows.length, renderSalesStatement);
        document.getElementById('salesPeriodTotal').innerText =
            `\u20B9${total.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
    }

    // ---- Purchase Report (mirrors Sales Statement, for Purchase + Raw Purchase) ----
    function onPurchPeriodChange() {
        const sel = document.getElementById('purchPeriod').value;
        document.getElementById('purchCustomWrap').style.display = (sel === 'custom') ? 'block' : 'none';
        renderPurchaseReport();
    }

    let purchaseReportRowOrder = [];
    function renderPurchaseReport() {
        clearSelection('purchaseReport');
        const range = periodRange(document.getElementById('purchPeriod').value,
                                  document.getElementById('purchFrom').value,
                                  document.getElementById('purchTo').value);
        const rows = sortByDate(
            transactions.filter(t => (t.type === 'Purchase' || t.type === 'RawPurchase') && inRange(t.date, range)),
            'purchaseReport'
        );

        const body = document.getElementById('purchaseReportBody');
        body.innerHTML = '';
        let total = 0;

        if (rows.length === 0) {
            body.innerHTML = '<tr><td colspan="11" style="text-align:center; color:var(--text-muted);">No purchases in this period.</td></tr>';
        } else {
            purchaseReportRowOrder = rows.map(t => t.id);
            rows.forEach(t => { total += t.grandTotal; }); // full-set total, independent of which page is showing
            const pageRows = paginateRows('purchaseReport', rows);
            pageRows.forEach(t => {
                const cat = t.subLedger
                    ? `<span style="color:var(--violet); text-decoration:underline; cursor:pointer;" onclick="event.stopPropagation(); openCategoryDetail('${escapeHtml(t.subLedger)}')" title="Open category detail">${escapeHtml(t.subLedger)}</span>`
                    : '<span style="color:var(--text-muted);">&mdash;</span>';
                const typeLabel = t.type === 'RawPurchase'
                    ? '<span style="color:var(--success); font-weight:bold;">Raw Purchase</span>'
                    : '<span style="color:var(--text-main);">Purchase</span>';
                body.insertAdjacentHTML('beforeend', `
                    <tr style="cursor:pointer;">
                        <td class="no-print" data-select-col="purchaseReport" style="display:none;" onclick="event.stopPropagation();">
                            <input type="checkbox" data-select-key="purchaseReport" data-select-id="${t.id}" onchange="toggleRowSelection('purchaseReport', ${t.id}, this.checked)">
                        </td>
                        <td onclick="printInvoice(${t.id})">${t.date}</td>
                        <td onclick="printInvoice(${t.id})">${escapeHtml(t.invNo)}</td>
                        <td style="color:var(--accent); text-decoration:underline;" onclick="event.stopPropagation(); openPartyLedgerFromReport(${t.partyId})" title="Open vendor ledger">${escapeHtml(t.partyName)}</td>
                        <td onclick="printInvoice(${t.id})">${typeLabel}</td>
                        <td onclick="printInvoice(${t.id})">${cat}</td>
                        <td onclick="printInvoice(${t.id})">${t.items ? t.items.length : 0}</td>
                        <td onclick="printInvoice(${t.id})">\u20B9${money(t.taxable)}</td>
                        <td onclick="printInvoice(${t.id})">\u20B9${money(t.totalTax)}</td>
                        <td onclick="printInvoice(${t.id})" style="font-weight:bold;">\u20B9${money(t.grandTotal)}${transportOf(t.id) > 0 ? `<div style="font-size:0.68rem; font-weight:400; color:var(--text-muted);">+ Transport \u20B9${money(transportOf(t.id))}</div>` : ''}</td>
                        <td class="no-print" style="display:flex; gap:6px;">
                            <button onclick="event.stopPropagation(); deleteVoucherSmart(${t.id})" class="btn-danger" style="padding:3px 9px; font-size:0.7rem;">Delete</button>
                        </td>
                    </tr>
                `);
            });
        }
        renderPaginationControls('purchaseReport', rows.length, renderPurchaseReport);
        document.getElementById('purchPeriodTotal').innerText =
            `\u20B9${total.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
    }

    // Recomputes what the GST SHOULD be for a Sales voucher, from each
    // line's MRP and the item's own assigned GST rate — independent of
    // whatever taxable/tax the voucher itself was posted with. This is for
    // the GST Liability report only: it never writes back to the voucher,
    // never touches stock, and never touches any balance. The voucher
    // itself, the invoice you print, and Pending to Receive all keep
    // showing exactly what was actually charged at the counter.
    //
    // Why this is needed: items are commonly sold at MRP with Nil GST
    // recorded on the voucher (nothing collected at the counter), but each
    // item still carries its real slab (e.g. 5%) on its master record. For
    // filing, the tax due is worked out backward from that MRP and slab —
    // this is exactly that calculation, done once here instead of by
    // re-entering every sale a second time.
    function onGiwFilterChange() {
        document.getElementById('giwCustomWrap').style.display =
            (document.getElementById('giwPeriod').value === 'custom') ? 'block' : 'none';
        renderGstItemWise();
    }

    function populateGiwItemOptions() {
        const sel = document.getElementById('giwItem');
        if (!sel) return;
        const keep = sel.value;
        let html = '<option value="">-- Select Item --</option>';
        [...stockItems].sort((a, b) => a.name.localeCompare(b.name)).forEach(it => {
            html += `<option value="${it.id}">${escapeHtml(it.name)}</option>`;
        });
        sel.innerHTML = html;
        if (keep && [...sel.options].some(o => o.value === keep)) sel.value = keep;
    }

    // Quantity sold, taxable value and inclusive total for ONE item over a
    // period \u2014 on the same master-rate basis reportTaxForSale() uses for
    // the whole GST Liability report, so this can never disagree with it.
    function renderGstItemWise() {
        populateGiwItemOptions();
        const itemId = document.getElementById('giwItem').value;
        const emptyEl = document.getElementById('giwEmpty');
        const statsEl = document.getElementById('giwStats');
        if (!itemId) {
            emptyEl.style.display = 'block';
            statsEl.style.display = 'none';
            return;
        }
        const range = periodRange(document.getElementById('giwPeriod').value,
                                  document.getElementById('giwFrom').value,
                                  document.getElementById('giwTo').value);
        const item = stockItems.find(s => s.id == itemId);
        let qty = 0, taxable = 0, tax = 0;
        transactions.forEach(t => {
            if (t.type !== 'Sales' || !inRange(t.date, range) || !Array.isArray(t.items)) return;
            t.items.forEach(it => {
                if (it.itemId != itemId) return;
                const baseRate = (it.masterRateAtSale != null) ? it.masterRateAtSale : (it.inclRate || 0);
                const mrp = baseRate * (it.qty || 0);
                const rate = it.gstRate || 0;
                const lineTaxable = rate > 0 ? mrp / (1 + rate / 100) : mrp;
                qty += (it.qty || 0);
                taxable += lineTaxable;
                tax += (mrp - lineTaxable);
            });
        });
        const fmt = n => (n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        document.getElementById('giwQty').innerText = `${qty} ${item ? escapeHtml(item.uom) : ''}`;
        document.getElementById('giwTaxable').innerText = `\u20B9${fmt(taxable)}`;
        document.getElementById('giwTotal').innerText = `\u20B9${fmt(taxable + tax)}`;
        emptyEl.style.display = 'none';
        statsEl.style.display = 'grid';
    }

    function reportTaxForSale(t) {
        if (!Array.isArray(t.items) || !t.items.length) {
            // Cash-type Sales carry no line items — nothing to recompute
            // from, so fall back to whatever the voucher itself recorded.
            return { taxable: t.taxable || 0, tax: t.totalTax || 0 };
        }
        let taxable = 0, tax = 0;
        t.items.forEach(it => {
            // Uses the master rate as it stood AT THE TIME of this sale
            // (masterRateAtSale, captured when the line was added) — never
            // the item's current rate. A rate change in Masters today must
            // only affect sales made after that change, not recalculate
            // filings that are already done. Older vouchers posted before
            // this snapshot existed fall back to the line's own inclRate,
            // which was the best available figure at the time.
            const baseRate = (it.masterRateAtSale != null) ? it.masterRateAtSale : (it.inclRate || 0);
            const mrp = baseRate * (it.qty || 0);
            const rate = it.gstRate || 0;
            const lineTaxable = rate > 0 ? mrp / (1 + rate / 100) : mrp;
            taxable += lineTaxable;
            tax += (mrp - lineTaxable);
        });
        return { taxable, tax };
    }

    // One-time backfill: stamps each Sales line's masterRateAtSale where it
    // doesn't already have one, using the item's current rate. Only correct
    // when that rate has always been what it is now — the confirmation
    // dialog says so explicitly, since this is a books app and an
    // irreversible batch change deserves being certain, not just clicked.
    function countGstBackfillCandidates() {
        let vouchers = 0, lines = 0;
        transactions.forEach(t => {
            if (t.type !== 'Sales' || !Array.isArray(t.items)) return;
            const need = t.items.some(it => it.masterRateAtSale == null);
            if (need) {
                vouchers++;
                lines += t.items.filter(it => it.masterRateAtSale == null).length;
            }
        });
        return { vouchers, lines };
    }

    async function runGstBackfill() {
        const { vouchers, lines } = countGstBackfillCandidates();
        if (!vouchers) {
            document.getElementById('backfillGstSummary').innerText = 'Nothing to fix — every sale already has this.';
            return;
        }
        const ok = await confirmAsync(
            `This will stamp the CURRENT rate from Masters onto ${lines} sale line${lines === 1 ? '' : 's'} ` +
            `across ${vouchers} past voucher${vouchers === 1 ? '' : 's'} that don't have one yet.\n\n` +
            `Only continue if you're sure none of those items' rates have changed since these sales were made.`
        );
        if (!ok) return;

        let stamped = 0;
        transactions.forEach(t => {
            if (t.type !== 'Sales' || !Array.isArray(t.items)) return;
            t.items.forEach(it => {
                if (it.masterRateAtSale != null) return;
                const master = stockItems.find(s => s.id == it.itemId);
                if (!master) return; // item since deleted — nothing to stamp from
                it.masterRateAtSale = master.rate;
                stamped++;
            });
        });

        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        syncCloud();
        logAudit('Edited', { invNo: `${stamped} sale line(s)`, type: 'GST backfill', grandTotal: 0 },
                  'One-time GST report backfill from current item rates');
        document.getElementById('backfillGstSummary').innerText =
            `Done — ${stamped} line(s) updated. Check the GST Liability report to confirm the figures look right.`;
        showSyncToast('ok', 'Old sales updated for the GST report');
    }

    // ---- GST Liability (dashboard tile drill-down): mini GST return ----
    function onGstPeriodChange() {
        const sel = document.getElementById('gstPeriod').value;
        document.getElementById('gstCustomWrap').style.display = (sel === 'custom') ? 'block' : 'none';
        renderGstLiability();
    }

    // Keeps the Category dropdown in sync with whatever sub-ledgers
    // actually exist, rather than a fixed Fertiliser/Seeds/Pesticides list —
    // stays correct if categories are ever renamed or added to.
    function populateGstSubLedgerOptions() {
        const sel = document.getElementById('gstSubLedger');
        if (!sel) return;
        const keep = sel.value;
        sel.innerHTML = '<option value="">All Categories</option>'
            + subLedgers.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
        if (keep && subLedgers.includes(keep)) sel.value = keep;
    }

    function renderGstLiability() {
        const range = periodRange(document.getElementById('gstPeriod').value,
                                  document.getElementById('gstFrom').value,
                                  document.getElementById('gstTo').value);
        const view = document.getElementById('gstView').value; // 'all' | 'taxed' | 'nil'
        const scope = document.getElementById('gstScope').value; // 'sales' | 'all'
        populateGstSubLedgerOptions();
        const subLedgerFilter = document.getElementById('gstSubLedger').value;

        // Same rule the dashboard figure itself uses: Output tax from Sales,
        // Input tax from Purchase only (Raw Purchase is tracked separately
        // and deliberately excluded from the main GST/Purchase totals).
        // Scope decides whether Purchase rows are in the mix at all \u2014
        // Sales and Purchase used to always be summed together, which
        // muddies the Sales-only figure a B2C GSTR-1 entry actually needs.
        const typeFilter = (scope === 'sales') ? (t => t.type === 'Sales') : (t => t.type === 'Sales' || t.type === 'Purchase');
        let rows = transactions.filter(t => typeFilter(t) && inRange(t.date, range));
        if (view === 'taxed') rows = rows.filter(t => t.taxType !== 'EXEMPT');
        else if (view === 'nil') rows = rows.filter(t => t.taxType === 'EXEMPT');
        if (subLedgerFilter) rows = rows.filter(t => t.subLedger === subLedgerFilter);
        rows = sortByDate(rows, 'gstLiability');

        const registerBody = document.getElementById('gstRegisterBody');
        registerBody.innerHTML = '';
        let outputTax = 0, inputTax = 0, outputTaxable = 0, inputTaxable = 0;

        // Header block \u2014 company details plus the period being viewed,
        // matching the letterhead-and-range layout of a printed sales
        // register rather than a plain report title.
        const bizEl = document.getElementById('gstRegBiz');
        const addrEl = document.getElementById('gstRegAddr');
        const titleEl = document.getElementById('gstRegTitle');
        const rangeEl = document.getElementById('gstRegRange');
        if (bizEl) bizEl.innerText = 'Sarvadharani Seeds';
        if (addrEl) addrEl.innerText = [getCompanyAddress(), getCompanyMobile()].filter(Boolean).join(' \u00b7 ');
        if (titleEl) {
            let title = 'GST Sale';
            if (view === 'nil') title += ' \u2014 Nil GST';
            else if (view === 'taxed') title += ' \u2014 Taxed';
            if (subLedgerFilter) title += ` \u2014 ${subLedgerFilter}`;
            if (scope === 'all') title += ' (incl. Purchases)';
            titleEl.innerText = title;
        }

        if (rangeEl) {
            const fmtDate = d => d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
            rangeEl.innerText = range ? `${fmtDate(range.from)} to ${fmtDate(range.to)}` : 'All Time';
        }

        const fmt = n => (n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

        if (rows.length === 0) {
            const emptyMsg = view === 'nil' ? 'No Nil GST transactions in this period.'
                            : view === 'taxed' ? 'No taxed GST transactions in this period.'
                            : 'No GST-contributing transactions in this period.';
            registerBody.innerHTML = `<tr><td colspan="7" style="text-align:center; color:var(--text-muted); padding:24px 0;">${emptyMsg}</td></tr>`;
        } else {
            // Rows are accumulated into an array and written to the DOM in a
            // single assignment at the end. Calling insertAdjacentHTML once
            // per row forces the browser to re-parse and re-lay-out the whole
            // table on every single iteration \u2014 on a 3000-row period that
            // made this report take ~1.5s while every other report rendered
            // in under 150ms.
            // Totals must reflect EVERY row in the period, not just the page
            // being viewed, so they're accumulated over the full set first.
            rows.forEach(t => {
                const isSale = (t.type === 'Sales');
                const f = isSale ? reportTaxForSale(t) : { taxable: t.taxable || 0, tax: t.totalTax || 0 };
                if (isSale) { outputTax += f.tax; outputTaxable += f.taxable; }
                else { inputTax += f.tax; inputTaxable += f.taxable; }
            });

            // Only the current page is rendered to the DOM. Rendering all
            // 3000 rows of a busy period took ~900ms; every other report
            // already paginates the same way, and "Save as PDF" temporarily
            // expands to every row (see printAllRows) so the exported file
            // still contains the complete period.
            const rowHtml = [];
            const pageRows = paginateRows('gstLiability', rows);
            pageRows.forEach(t => {
                const isSale = (t.type === 'Sales');
                const figures = isSale ? reportTaxForSale(t) : { taxable: t.taxable || 0, tax: t.totalTax || 0 };

                const partyDisplay = t.partyName || (t.accountName || 'Retail Sale');

                let itemLines = '';
                if (isSale && Array.isArray(t.items) && t.items.length) {
                    itemLines = t.items.map(it => {
                        const baseRate = (it.masterRateAtSale != null) ? it.masterRateAtSale : (it.inclRate || 0);
                        const mrpAmt = baseRate * (it.qty || 0);
                        const lineRate = it.gstRate || 0;
                        const lineAmt = lineRate > 0 ? mrpAmt / (1 + lineRate / 100) : mrpAmt;
                        const exRate = (it.qty || 0) > 0 ? lineAmt / it.qty : lineAmt;
                        return `<div class="gst-itemline">\u21B3 ${escapeHtml(it.name)} : ${it.qty} ${escapeHtml(it.uom || '')} @ \u20B9${fmt(exRate)}</div>`;
                    }).join('');
                }

                const isInter = (t.taxType === 'INTER');
                const taxCell = isInter
                    ? `IGST: \u20B9${fmt(figures.tax)}`
                    : `CGST: \u20B9${fmt(figures.tax / 2)}<br>SGST: \u20B9${fmt(figures.tax / 2)}`;

                const rowTotal = figures.taxable + figures.tax;

                rowHtml.push(`<tr onclick="printInvoiceFromGst(${t.id})" title="Open invoice (report rates)"><td class="gst-nowrap">${escapeHtml(t.date)}</td><td><strong>${escapeHtml(partyDisplay)}</strong>${itemLines}</td><td>${escapeHtml(t.subLedger || '\u2014')}</td><td>${escapeHtml(t.invNo)}</td><td class="gst-mono">\u20B9${fmt(figures.taxable)}</td><td class="gst-mono-sm">${taxCell}</td><td class="gst-mono-b">\u20B9${fmt(rowTotal)}</td></tr>`);
            });
            // Single DOM write for the whole table.
            registerBody.innerHTML = rowHtml.join('');
            renderPaginationControls('gstLiability', rows.length, renderGstLiability);
        }

        // Totals live above the table now (see gstTopTotals), not repeated
        // again down here \u2014 recalculated on every render so they always
        // match whatever Period / Scope / Summary / Category is selected.
        const totalTaxable = outputTaxable + inputTaxable;
        const totalTax = outputTax + inputTax;
        const totalGrand = totalTaxable + totalTax;
        const topTaxableEl = document.getElementById('gstTopTaxable');
        const topGrandEl = document.getElementById('gstTopGrand');
        if (topTaxableEl) topTaxableEl.innerText = `\u20B9${fmt(totalTaxable)}`;
        if (topGrandEl) topGrandEl.innerText = `\u20B9${fmt(totalGrand)}`;

        const card1 = document.getElementById('gstCard1Label');
        const card2 = document.getElementById('gstCard2Label');
        const card3 = document.getElementById('gstCard3Label');
        const outEl = document.getElementById('gstOutputTax');
        const inEl = document.getElementById('gstInputTax');
        const netEl = document.getElementById('gstNetPayable');

        if (view === 'nil') {
            // Tax is always ₹0 on Nil-rated supplies — what actually matters
            // for GSTR-1's Nil Rated section is the taxable VALUE, so show
            // that instead of a meaningless ₹0.00 "tax" figure.
            card1.innerText = 'Nil Rated Value (Sales)';
            card2.innerText = 'Nil Rated Value (Purchases)';
            card3.innerText = 'Total Nil Rated Value';
            outEl.innerText = `\u20B9${outputTaxable.toLocaleString('en-IN', {minimumFractionDigits: 2, maximumFractionDigits: 2})}`;
            inEl.innerText = `\u20B9${inputTaxable.toLocaleString('en-IN', {minimumFractionDigits: 2, maximumFractionDigits: 2})}`;
            netEl.innerText = `\u20B9${(outputTaxable + inputTaxable).toLocaleString('en-IN', {minimumFractionDigits: 2, maximumFractionDigits: 2})}`;
            netEl.style.color = 'var(--text-muted)';
        } else {
            card1.innerText = 'Output Tax (Sales)';
            card2.innerText = 'Input Tax (Purchases)';
            card3.innerText = 'Net Payable';
            const net = outputTax - inputTax;
            outEl.innerText = `\u20B9${outputTax.toLocaleString('en-IN', {minimumFractionDigits: 2, maximumFractionDigits: 2})}`;
            inEl.innerText = `\u20B9${inputTax.toLocaleString('en-IN', {minimumFractionDigits: 2, maximumFractionDigits: 2})}`;
            netEl.innerText = `\u20B9${Math.abs(net).toLocaleString('en-IN', {minimumFractionDigits: 2, maximumFractionDigits: 2})}${net < 0 ? ' (Credit)' : ''}`;
            netEl.style.color = net < 0 ? 'var(--success)' : 'var(--warning)';
        }

        // Applied last, after either branch above has already set its own
        // base label, so a Rs.0.00 Input Tax during "Without Purchases"
        // reads as "deliberately not counted" rather than looking like a
        // data problem.
        if (scope === 'sales' && card2) card2.innerText += ' \u2014 excluded';
    }

    // ---- Delivery Notes (dispatch records) ----
    function onDnPeriodChange() {
        const sel = document.getElementById('dnPeriod').value;
        document.getElementById('dnCustomWrap').style.display = (sel === 'custom') ? 'block' : 'none';
        renderDeliveryNotes();
    }

    let deliveryNotesRowOrder = [];
    function renderDeliveryNotes() {
        clearSelection('deliveryNotes');
        const range = periodRange(document.getElementById('dnPeriod').value,
                                  document.getElementById('dnFrom').value,
                                  document.getElementById('dnTo').value);
        const rows = sortByDate(
            transactions.filter(t => t.deliveryNote && inRange(t.date, range)),
            'deliveryNotes'
        );

        const body = document.getElementById('deliveryNotesBody');
        body.innerHTML = '';

        if (rows.length === 0) {
            body.innerHTML = '<tr><td colspan="8" style="text-align:center; color:var(--text-muted);">No delivery notes in this period.</td></tr>';
        } else {
            deliveryNotesRowOrder = rows.map(t => t.id);
            rows.forEach(t => {
                const itemList = (t.items || []).map(i => `${escapeHtml(i.name)} (${i.qty} ${escapeHtml(i.uom)})`).join(', ');
                const narrationHint = t.narration ? `<div style="font-size:0.72rem; color:var(--text-muted); font-style:italic; margin-top:3px;">${escapeHtml(t.narration)}</div>` : '';
                const transportBits = [];
                if (t.driverName) transportBits.push(escapeHtml(t.driverName) + (t.driverPhone ? ' (' + escapeHtml(t.driverPhone) + ')' : ''));
                if (t.vehicleNo) transportBits.push(escapeHtml(t.vehicleNo) + (t.vehicleType ? ' - ' + escapeHtml(t.vehicleType) : ''));
                const transportHtml = transportBits.length
                    ? transportBits.join('<br>')
                    : '<span style="color:var(--text-muted);">&mdash;</span>';
                body.insertAdjacentHTML('beforeend', `
                    <tr>
                        <td class="no-print" data-select-col="deliveryNotes" style="display:none;">
                            <input type="checkbox" data-select-key="deliveryNotes" data-select-id="${t.id}" onchange="toggleRowSelection('deliveryNotes', ${t.id}, this.checked)">
                        </td>
                        <td>${t.date}</td>
                        <td>${escapeHtml(t.invNo)}</td>
                        <td>${escapeHtml(t.partyName)}</td>
                        <td style="white-space:normal; max-width:280px;">${itemList}${narrationHint}</td>
                        <td style="white-space:normal;">${transportHtml}</td>
                        <td style="font-weight:bold;">\u20B9${money(t.grandTotal)}</td>
                        <td class="no-print" style="display:flex; gap:6px;">
                            <button onclick="printInvoice(${t.id})" class="btn-success" style="padding:4px 10px; font-size:0.72rem;">Print</button>
                            <button onclick="openEditModal(${t.id})" style="padding:4px 10px; font-size:0.72rem; width:auto;">Edit</button>
                            <button onclick="deleteDeliveryNote(${t.id})" class="btn-danger" style="padding:4px 10px; font-size:0.72rem;">Delete</button>
                        </td>
                    </tr>
                `);
            });
        }
        document.getElementById('dnCount').innerText = rows.length;
    }

    async function deleteDeliveryNote(txnId) {
        if (!isAdmin() && !hasPermission('deleteVoucher')) return alert("Only an admin, or a user with 'Delete a voucher' turned on, can delete a voucher.");
        const t = transactions.find(x => x.id == txnId);
        if (!t) return;
        if (!(await confirmAsync(`Delete delivery note ${t.invNo}?`))) return;
        logAudit('Deleted', t);
        transactions = transactions.filter(x => x.id != txnId);
        renumberSeriesAfterDelete(t);
        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        syncCloud();
        renderDeliveryNotes();
        render();
    }

    // Universal delete: routes to whichever specific delete function a
    // voucher type actually needs (each one reverses its own stock/ledger
    // effect correctly), then refreshes any ledger statement or report
    // that happens to be open so nothing shows stale figures afterward.
    async function deleteVoucherSmart(txnId) {
        const txn = transactions.find(t => t.id == txnId);
        if (!txn) return;

        if (txn.deliveryNote) {
            await deleteDeliveryNote(txnId);
        } else if (txn.conversion) {
            await deleteConversion(txnId);
        } else if (txn.optional) {
            await deleteOptional(txnId);
        } else {
            await deleteTransaction(txnId);
        }

        // deleteTransaction() blanks the ledger view as a safety default.
        // Only redraw it in place if the Party Ledger panel is genuinely
        // the one the person is looking at right now — otherwise
        // openLedgerStatement()'s own "jump to panelLedger if not already
        // there" behavior would yank them away from whatever report
        // (e.g. Purchase Report) they actually deleted from.
        const stillExists = transactions.some(t => t.id == txnId);
        const ledgerIsActive = document.getElementById('panelLedger').classList.contains('active');
        if (!stillExists && lastLedger && ledgerIsActive) {
            openLedgerStatement(lastLedger.kind, lastLedger.id);
        }
        // Keep whichever report panel is actually open current.
        const openPanelEl = document.querySelector('.panel.active');
        if (openPanelEl) {
            if (openPanelEl.id === 'panelSalesStatement' && typeof renderSalesStatement === 'function') renderSalesStatement();
            if (openPanelEl.id === 'panelPurchaseReport' && typeof renderPurchaseReport === 'function') renderPurchaseReport();
            if (openPanelEl.id === 'panelPendingReceivable' && typeof renderPendingReceivable === 'function') renderPendingReceivable();
            if (openPanelEl.id === 'panelPendingPayable' && typeof renderPendingPayable === 'function') renderPendingPayable();
            if (openPanelEl.id === 'panelGstLiability' && typeof renderGstLiability === 'function') renderGstLiability();
            if (openPanelEl.id === 'panelInvoiceGapCheck' && typeof renderInvoiceGapCheck === 'function') renderInvoiceGapCheck();
        }
    }

    // ================================================================
    // RAW PURCHASE ENTRY (seed processing plant: buying raw seed, usually
    // in Quintals). Posts a normal Purchase voucher — same stock increase,
    // vendor ledger, and GST handling as the main voucher screen — just
    // through a faster, dedicated form. Items bought here are flagged
    // rawMaterial so the Conversion screen's "Raw Item" dropdown can find them.
    // ================================================================
    function populateRawPurchaseDropdowns() {
        const pSel = document.getElementById('rpParty');
        let rpHtml = '<option value="">-- Choose Farmer / Vendor --</option>';
        parties.forEach(p => { rpHtml += `<option value="${p.id}">${escapeHtml(p.name)} (${p.type})</option>`; });
        pSel.innerHTML = rpHtml;

        const iSel = document.getElementById('rpItem');
        fillTransportAccounts('rpTransportAcc');
        iSel.innerHTML = '<option value="">-- Select Raw Item --</option>';
        stockItems.filter(i => i.rawMaterial).forEach(i =>
            iSel.insertAdjacentHTML('beforeend', `<option value="${i.id}">${escapeHtml(i.name)} (Stock: ${i.qty} ${escapeHtml(i.uom)})</option>`
        ));
    }

    function autoFillRawItem() {
        const id = document.getElementById('rpItem').value;
        const item = stockItems.find(s => s.id == id);
        document.getElementById('rpRate').value = item ? item.rate : '';
        recomputeRawPurchaseTotal();
    }

    async function quickAddRawItem() {
        const name = document.getElementById('rpItemQuickName').value.trim();
        if (!name) return alert("Enter the raw item's name first.");
        const hsn = document.getElementById('rpItemQuickHsn').value.trim();

        const normalizedNewRawItem = normalizeNameForDupCheck(name);
        const similarRawItem = stockItems.find(s => normalizeNameForDupCheck(s.name) === normalizedNewRawItem);
        if (similarRawItem) {
            const proceed = await confirmAsync(`A stock item named "${similarRawItem.name}" already exists.\n\nAdd "${name}" anyway as a separate item?`);
            if (!proceed) return;
        }

        const newItem = {
            id: newId(stockItems),
            name: name,
            groupId: null,
            hsn: hsn,
            uom: 'Quintal',
            qty: 0,
            openingQty: 0,
            rate: 0,
            gstRate: 5,
            rawMaterial: true
        };
        stockItems.push(newItem);
        localStorage.setItem('tally_mob_stock', JSON.stringify(stockItems));
        syncCloud();

        populateRawPurchaseDropdowns();
        document.getElementById('rpItem').value = newItem.id;
        document.getElementById('rpItemQuickName').value = '';
        document.getElementById('rpItemQuickHsn').value = '';
        document.getElementById('rpItemQuickAdd').classList.remove('active');
        render();
    }

    function onRpUnitChange() {
        const unit = document.getElementById('rpUnit').value;
        document.getElementById('rpRateLabel').innerText = `Rate / ${unit === 'Bags' ? 'Bag' : 'Quintal'} (\u20B9 Incl. GST)`;
        const wrap = document.getElementById('rpBagWtWrap');
        if (wrap) wrap.style.display = (unit === 'Bags') ? '' : 'none';
        updateRpQtlPreview();
    }

    // Bags -> quintals, shown live so the figure that lands in the lot and
    // the register is visible before saving rather than a silent conversion.
    function rpQuintals() {
        const qty = parseFloat(document.getElementById('rpQty').value) || 0;
        const unit = document.getElementById('rpUnit').value;
        if (unit === 'Quintal') return qty;
        const bagWt = parseFloat(document.getElementById('rpBagWt') ? document.getElementById('rpBagWt').value : '') || 0;
        return bagWt > 0 ? (qty * bagWt) / 100 : 0;
    }

    function updateRpQtlPreview() {
        updateRpLotCapacity();
        const el = document.getElementById('rpQtlPreview');
        if (!el) return;
        const unit = document.getElementById('rpUnit').value;
        if (unit !== 'Bags') { el.innerText = ''; return; }
        const q = rpQuintals();
        el.innerText = q > 0 ? `= ${q.toFixed(2)} Quintal for the lot / register` : 'Enter bag weight to convert to quintals';
    }

    function recomputeRawPurchaseTotal() {
        const itemId = document.getElementById('rpItem').value;
        const item = stockItems.find(s => s.id == itemId);
        const qty = parseFloat(document.getElementById('rpQty').value) || 0;
        const rate = parseFloat(document.getElementById('rpRate').value) || 0;
        const taxType = document.getElementById('rpTaxType').value;
        const mode = (taxType === 'EXEMPT') ? 'EXEMPT' : 'INCL';
        const gstRate = item ? item.gstRate : 0;
        const res = calculateLine(rate, qty, gstRate, mode);
        document.getElementById('rpTotalDisplay').innerText = `\u20B9${res.lineTotal.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
        return res;
    }
    document.getElementById('rpQty').addEventListener('input', recomputeRawPurchaseTotal);
    document.getElementById('rpRate').addEventListener('input', recomputeRawPurchaseTotal);
    document.getElementById('rpTaxType').addEventListener('change', recomputeRawPurchaseTotal);

    document.getElementById('rawPurchaseForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!isAdmin() && !hasPermission('postVouchers')) return alert("Only an admin, or a user with 'Post new vouchers' turned on, can post a voucher.");
        const partyId = document.getElementById('rpParty').value;
        const itemId = document.getElementById('rpItem').value;
        const qty = parseFloat(document.getElementById('rpQty').value);
        const rate = parseFloat(document.getElementById('rpRate').value);
        const rpLotSel = document.getElementById('rpLot');
        let chosenLotId = rpLotSel ? rpLotSel.value : '';
        let autoPlan = null;
        if (chosenLotId === 'AUTO') {
            if (document.getElementById('rpUnit').value === 'Bags' && rpQuintals() <= 0) {
                return alert("Enter the weight per bag \u2014 it's needed to convert this purchase to quintals for the lot and the processing register.");
            }
            autoPlan = planRpLot();
            if (!autoPlan) return alert("Please select the raw item being purchased.");
            if (autoPlan.error) return alert(autoPlan.error);
            if (autoPlan.lot) {
                const cap = lotCapacity(autoPlan.lot.id);
                const kg = q => (q * 100).toLocaleString('en-IN', { maximumFractionDigits: 0 });
                const ans = await confirmAsync(
                    `This farmer's lot ${autoPlan.lot.lotNo} already has ${kg(cap.used)} kg`
                    + (cap.maxQtl == null ? '' : ` and ${kg(cap.remaining)} kg of space left`) + `.\n\nThis purchase is ${kg(rpQuintals())} kg. Add it to this lot, or open a new lot?`,
                    { okText: 'Add to this lot', cancelText: 'Create new lot', tri: true, danger: false });
                if (ans === false) return;   // dismissed: nothing is posted
                if (ans === 'other') {
                    autoPlan = planLot(stockItems.find(x => x.id == itemId).name, rpQuintals(), document.getElementById('rpDate').value, partyId, true);
                    if (autoPlan.error) return alert(autoPlan.error);
                }
            }
            chosenLotId = autoPlan.lot ? String(autoPlan.lot.id) : '';   // a brand-new lot can't be over its cap
        }
        // A lot total in quintals can't be built from bags without knowing
        // what a bag weighs — better to stop than record a zero that would
        // quietly corrupt the lot and the register.
        if (document.getElementById('rpUnit').value === 'Bags' && chosenLotId && rpQuintals() <= 0) {
            return alert("Enter the weight per bag \u2014 it's needed to convert this purchase to quintals for the lot and the processing register.");
        }
        // Seed certification caps lot size; going over means the seed must
        // legally be split into a separate lot number. Warned rather than
        // hard blocked, since historical entries sometimes have to be
        // recorded as they actually happened — but it can't pass unnoticed.
        if (chosenLotId) {
            const cap = lotCapacity(chosenLotId);
            if (cap.maxQtl != null) {
                const after = cap.used + rpQuintals();
                if (after > cap.maxQtl + 0.0001) {
                    const kgFmt = q => (q * 100).toLocaleString('en-IN', { maximumFractionDigits: 0 });
                    const lotObj = lotById(chosenLotId);
                    const proceed = await confirmAsync(
                        `This would put lot ${lotObj ? lotObj.lotNo : ''} over its certification limit.\n\n`
                        + `Already in lot: ${kgFmt(cap.used)} kg\n`
                        + `This purchase: ${kgFmt(rpQuintals())} kg\n`
                        + `Total would be: ${kgFmt(after)} kg\n`
                        + `Maximum allowed: ${kgFmt(cap.maxQtl)} kg\n\n`
                        + `Seed above the limit has to go into a new lot number for certification. Save anyway?`,
                        { danger: false, okText: 'Save anyway' });
                    if (!proceed) return;
                }
            }
        }

        const transport = readTransport('rpTransportAmt', 'rpTransportAcc');
        if (!transport) return;
        const purchaseUnit = document.getElementById('rpUnit').value; // 'Quintal' or 'Bags' — as entered this purchase, no conversion applied
        if (!partyId) return alert("Please choose a vendor.");
        if (!itemId) return alert("Please select the raw item being purchased.");
        if (isNaN(qty) || qty <= 0) return alert("Enter a valid quantity.");
        if (isNaN(rate) || rate < 0) return alert("Enter a valid rate.");

        const partyObj = parties.find(p => p.id == partyId);
        const item = stockItems.find(s => s.id == itemId);
        const taxType = document.getElementById('rpTaxType').value;
        const mode = (taxType === 'EXEMPT') ? 'EXEMPT' : 'INCL';
        const res = calculateLine(rate, qty, item.gstRate, mode);

        // Raw Purchase increases stock, same as a normal Purchase — it's
        // just tagged as its own voucher type so it's tracked separately
        // from the main Purchase/GST totals (Raw Purchase Report instead).
        item.qty += qty;
        item.rawMaterial = true;
        localStorage.setItem('tally_mob_stock', JSON.stringify(stockItems));
        syncCloud();

        if (autoPlan) chosenLotId = String(applyRpLotPlan(autoPlan));
        const txn = {
            id: newId(transactions),
            invNo: nextVoucherNo('RawPurchase', 'RPUR', null, document.getElementById('rpDate').value),
            date: document.getElementById('rpDate').value,
            type: 'RawPurchase',
            rawPurchase: true,
            // Seed Processing Register fields. rawQtl normalises the entered
            // quantity to QUINTALS regardless of the unit typed, so the lot
            // and register totals never mix Bags and Quintals silently.
            lotId: chosenLotId ? Number(chosenLotId) : null,
            lotNo: (() => {
                const l = chosenLotId ? seedLots.find(x => x.id == chosenLotId) : null;
                return l ? l.lotNo : '';
            })(),
            moisturePct: (() => {
                const el = document.getElementById('rpMoisture');
                const v = el ? parseFloat(el.value) : NaN;
                return isFinite(v) ? v : null;
            })(),
            rawQtl: rpQuintals(),
            rawUnitEntered: purchaseUnit,
            taxType: taxType,
            rateMode: mode,
            subLedger: '',
            partyId: partyObj.id,
            partyName: partyObj.name,
            items: [{
                itemId: item.id, name: item.name, hsn: item.hsn, uom: purchaseUnit,
                qty: qty, inclRate: rate, gstRate: item.gstRate,
                taxable: res.taxable, taxAmount: res.taxAmount, lineTotal: res.lineTotal
            }],
            taxable: res.taxable,
            totalTax: res.taxAmount,
            grandTotal: res.lineTotal,
            narration: document.getElementById('rpNarration').value.trim()
        };
        transactions.push(txn);
        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        syncCloud();
        if (transport.amt > 0) postTransportExpense(txn, transport.amt, transport.acc);

        e.target.reset();
        document.getElementById('rpDate').valueAsDate = new Date();
        document.getElementById('rpTotalDisplay').innerText = '\u20B90.00';
        onRpUnitChange(); // reset the rate label back to Quintal, matching the form reset
        populateRawPurchaseDropdowns();
        render();
        haptic('success');
        showSyncToast('ok', `Raw purchase posted \u2022 ${qty} ${purchaseUnit} of ${item.name} \u2022 ${txn.invNo}`);
    });

    // ================================================================
    // STOCK CONVERSION (raw seed -> processed bags). Reduces the raw
    // item's stock by the quantity consumed, increases the processed
    // item's stock by whatever quantity was actually produced (entered
    // manually, since real output varies with moisture/wastage). Recorded
    // as its own transaction type so it can be reported on separately and
    // never gets mixed into Sales/Purchase totals, GST, or party ledgers.
    // ================================================================
    function populateConversionDropdowns() {
        const rawSel = document.getElementById('cvRawItem');
        const prevRaw = rawSel.value;
        rawSel.innerHTML = '<option value="">-- Select Raw Item --</option>';
        stockItems.filter(i => i.rawMaterial).forEach(i =>
            rawSel.insertAdjacentHTML('beforeend', `<option value="${i.id}">${escapeHtml(i.name)} (Available: ${i.qty} ${escapeHtml(i.uom)})</option>`
        ));
        if (prevRaw) rawSel.value = prevRaw;

        const procSel = document.getElementById('cvProcessedItem');
        const prevProc = procSel.value;
        procSel.innerHTML = '<option value="">-- Select Processed Item --</option>';
        stockItems.filter(i => i.processedGood).forEach(i =>
            procSel.insertAdjacentHTML('beforeend', `<option value="${i.id}">${escapeHtml(i.name)} (Stock: ${i.qty} ${escapeHtml(i.uom)})</option>`
        ));
        if (prevProc) procSel.value = prevProc;

        updateConversionAvailability();
    }

    // Processing lot: the oldest lot of the same variety that has raw seed in
    // and is not processed yet (first in, first processed). Only fills an
    // empty box unless force is set, so a lot chosen by hand is never overwritten.
    // Processed (bag) lot number = raw lot number + -P<run>, so the bags can
    // be traced to the raw lot. Run counts the processing entries already
    // made for that lot (stored on each entry so deleting one never renames
    // bags already labelled).
    function nextProcessedLotNo(lotId) {
        const lot = lotById(lotId);
        if (!lot) return '';
        const runs = transactions.filter(x => x.conversion && x.lotId == lotId);
        let n = runs.length + 1;
        const used = new Set(runs.map(x => x.processedLotNo));
        while (used.has(`${lot.lotNo}-P${n}`)) n++;
        return `${lot.lotNo}-P${n}`;
    }

    function updateCvProcessedLot() {
        const el = document.getElementById('cvProcLot');
        const sel = document.getElementById('cvLot');
        if (el) el.innerHTML = (sel && sel.value) ? `Processed lot no. for these bags: <b>${escapeHtml(nextProcessedLotNo(sel.value))}</b>` : '';
    }

    function autoPickCvLot(force) {
        const sel = document.getElementById('cvLot');
        const item = stockItems.find(s => s.id == document.getElementById('cvRawItem').value);
        if (!sel || !item || (sel.value && !force)) return;
        const code = varietyCode(item.name);
        const lot = seedLots
            .filter(l => varietyCode(l.variety) === code && ['Raw In', 'Dried'].includes(lotStatus(l.id)))
            .sort((x, y) => lotSeq(x) - lotSeq(y))[0];
        sel.value = lot ? String(lot.id) : '';
        updateCvProcessedLot();
    }

    function onConversionRawChange() {
        autoPickCvLot(true);
        updateConversionAvailability();
    }

    function updateConversionAvailability() {
        const rawId = document.getElementById('cvRawItem').value;
        const item = stockItems.find(s => s.id == rawId);
        const note = document.getElementById('cvRawAvailability');
        if (!item) { note.innerText = ''; return; }
        const qty = parseFloat(document.getElementById('cvRawQty').value) || 0;
        const remaining = item.qty - qty;
        note.innerHTML = `Available: <strong>${item.qty} ${escapeHtml(item.uom)}</strong>`
            + (qty > 0 ? ` &rarr; remaining after this conversion: <strong style="color:${remaining < 0 ? 'var(--danger)' : 'var(--accent)'};">${remaining} ${escapeHtml(item.uom)}</strong>` : '');
    }

    function quickAddProcessedItem() {
        const name = document.getElementById('cvProcessedQuickName').value.trim();
        if (!name) return alert("Enter the processed item's name first.");
        const hsn = document.getElementById('cvProcessedQuickHsn').value.trim();
        const uom = document.getElementById('cvProcessedQuickUom').value.trim() || 'Bag';
        const newItem = {
            id: newId(stockItems),
            name: name,
            groupId: null,
            hsn: hsn,
            uom: uom,
            qty: 0,
            openingQty: 0,
            rate: 0,
            gstRate: 5,
            processedGood: true
        };
        stockItems.push(newItem);
        localStorage.setItem('tally_mob_stock', JSON.stringify(stockItems));
        syncCloud();

        populateConversionDropdowns();
        document.getElementById('cvProcessedItem').value = newItem.id;
        document.getElementById('cvProcessedQuickName').value = '';
        document.getElementById('cvProcessedQuickHsn').value = '';
        document.getElementById('cvProcessedQuickUom').value = '';
        document.getElementById('cvProcessedQuickAdd').classList.remove('active');
        render();
    }

    document.getElementById('conversionForm').addEventListener('submit', (e) => {
        e.preventDefault();
        if (!isAdmin() && !hasPermission('postVouchers')) return alert("Only an admin, or a user with 'Post new vouchers' turned on, can post a voucher.");
        const rawId = document.getElementById('cvRawItem').value;
        const procId = document.getElementById('cvProcessedItem').value;
        const rawQty = parseFloat(document.getElementById('cvRawQty').value);
        const outQty = parseFloat(document.getElementById('cvOutQty').value);

        if (!rawId) return alert("Please select the raw item being consumed.");
        if (!procId) return alert("Please select the processed item being produced.");
        if (isNaN(rawQty) || rawQty <= 0) return alert("Enter a valid quantity consumed.");
        if (isNaN(outQty) || outQty <= 0) return alert("Enter a valid quantity produced.");

        const rawItem = stockItems.find(s => s.id == rawId);
        const procItem = stockItems.find(s => s.id == procId);
        if (!rawItem || !procItem) return alert("Selected item no longer exists.");
        if (rawItem.qty < rawQty) {
            return alert(`Not enough raw stock: only ${rawItem.qty} ${rawItem.uom} of ${rawItem.name} available.`);
        }

        // The processed lot number and the register need these two figures.
        autoPickCvLot(false);
        if (document.getElementById('cvLot').value) {
            if (!(parseFloat(document.getElementById('cvCleanedQtl').value) > 0)) return alert("Enter the Cleaned Seed Realised (Qtl) \u2014 the processing register and lot need it.");
            if (!(parseFloat(document.getElementById('cvPackSize').value) > 0)) return alert("Enter the pack size (kg) \u2014 the processing register and lot need it.");
        }

        rawItem.qty -= rawQty;
        procItem.qty += outQty;
        localStorage.setItem('tally_mob_stock', JSON.stringify(stockItems));
        syncCloud();

        autoPickCvLot(false);
        const conv = {
            id: newId(transactions),
            invNo: nextVoucherNo('Conversion', 'CONV', null, document.getElementById('cvDate').value),
            date: document.getElementById('cvDate').value,
            type: 'Conversion',
            conversion: true,
            // Links this processing run to a lot, so the register can trace
            // raw seed through to cleaned seed for each grower in that lot.
            lotId: (() => {
                const s = document.getElementById('cvLot');
                return (s && s.value) ? Number(s.value) : null;
            })(),
            processedLotNo: (() => {
                const s = document.getElementById('cvLot');
                return (s && s.value) ? nextProcessedLotNo(s.value) : '';
            })(),
            lotNo: (() => {
                const s = document.getElementById('cvLot');
                if (!s || !s.value) return '';
                const l = seedLots.find(x => x.id == s.value);
                return l ? l.lotNo : '';
            })(),
            cleanedQtl: (() => {
                const el = document.getElementById('cvCleanedQtl');
                const v = el ? parseFloat(el.value) : NaN;
                return isFinite(v) ? v : 0;
            })(),
            packSizeKg: (() => {
                const el = document.getElementById('cvPackSize');
                const v = el ? parseFloat(el.value) : NaN;
                return isFinite(v) && v > 0 ? v : null;
            })(),
            rawItemId: rawItem.id,
            rawItemName: rawItem.name,
            rawUom: rawItem.uom,
            rawQty: rawQty,
            processedItemId: procItem.id,
            processedItemName: procItem.name,
            processedUom: procItem.uom,
            outQty: outQty,
            notes: document.getElementById('cvNotes').value.trim(),
            // Kept for compatibility with anywhere the code expects a
            // grandTotal/partyId/items shape on a generic "transaction".
            partyId: null,
            partyName: '',
            items: [],
            taxable: 0,
            totalTax: 0,
            grandTotal: 0
        };
        transactions.push(conv);
        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        syncCloud();

        e.target.reset();
        document.getElementById('cvDate').valueAsDate = new Date();
        populateConversionDropdowns();
        render();
        haptic('success');
        showSyncToast('ok', `Conversion posted \u2022 ${rawQty} ${rawItem.uom} of ${rawItem.name} \u2192 ${outQty} ${procItem.uom} of ${procItem.name}`);
    });

    async function deleteConversion(convId) {
        if (!isAdmin() && !hasPermission('deleteVoucher')) return alert("Only an admin, or a user with 'Delete a voucher' turned on, can delete a voucher.");
        const conv = transactions.find(t => t.id == convId);
        if (!conv) return;
        if (!(await confirmAsync(`Delete conversion ${conv.invNo}? This will reverse the stock movement (raw stock restored, processed stock reduced).`))) return;
        logAudit('Deleted', conv);

        const rawItem = stockItems.find(s => s.id == conv.rawItemId);
        const procItem = stockItems.find(s => s.id == conv.processedItemId);
        if (rawItem) rawItem.qty += conv.rawQty;
        if (procItem) {
            if (procItem.qty < conv.outQty) {
                return alert(`Cannot delete: ${procItem.name} only has ${procItem.qty} ${procItem.uom} left, but this conversion produced ${conv.outQty}. Some of that stock has already been sold/used elsewhere.`);
            }
            procItem.qty -= conv.outQty;
        }
        localStorage.setItem('tally_mob_stock', JSON.stringify(stockItems));
        syncCloud();

        transactions = transactions.filter(t => t.id != convId);
        renumberSeriesAfterDelete(conv);
        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        syncCloud();

        renderProcessedReport();
        render();
    }

    // ---- Processed Report ----
    function onPrPeriodChange() {
        const sel = document.getElementById('prPeriod').value;
        document.getElementById('prCustomWrap').style.display = (sel === 'custom') ? 'block' : 'none';
        renderProcessedReport();
    }

    function renderProcessedReport() {
        const range = periodRange(document.getElementById('prPeriod').value,
                                  document.getElementById('prFrom').value,
                                  document.getElementById('prTo').value);
        const rows = sortByDate(
            transactions.filter(t => t.conversion && inRange(t.date, range)),
            'processedReport'
        );

        const body = document.getElementById('processedReportBody');
        body.innerHTML = '';
        let rawTotal = 0, outTotal = 0;

        if (rows.length === 0) {
            body.innerHTML = '<tr><td colspan="7" style="text-align:center; color:var(--text-muted);">No conversions in this period.</td></tr>';
        } else {
            rows.forEach(t => {
                rawTotal += t.rawQty;
                outTotal += t.outQty;
                body.insertAdjacentHTML('beforeend', `
                    <tr>
                        <td>${t.date}</td>
                        <td>${escapeHtml(t.rawItemName)}</td>
                        <td style="color:var(--pink); font-weight:bold;">-${t.rawQty} ${escapeHtml(t.rawUom)}</td>
                        <td>${escapeHtml(t.processedItemName)}${t.processedLotNo ? `<div style="font-size:0.7rem; color:var(--text-muted);">Lot ${escapeHtml(t.processedLotNo)}</div>` : ''}</td>
                        <td style="color:var(--success); font-weight:bold;">+${t.outQty} ${escapeHtml(t.processedUom)}</td>
                        <td style="color:var(--text-muted);">${escapeHtml(t.notes || '-')}</td>
                        <td><button onclick="deleteConversion(${t.id})" class="btn-danger" style="padding:4px 10px; font-size:0.72rem;">Delete</button></td>
                    </tr>
                `);
            });
        }

        document.getElementById('prRawTotal').innerText = rawTotal.toLocaleString('en-IN');
        document.getElementById('prOutTotal').innerText = outTotal.toLocaleString('en-IN');
        document.getElementById('prCount').innerText = rows.length;

        // Processed stock on hand summary (all-time produced vs current stock)
        const stockBody = document.getElementById('processedStockBody');
        stockBody.innerHTML = '';
        const processedItems = stockItems.filter(i => i.processedGood);
        if (processedItems.length === 0) {
            stockBody.innerHTML = '<tr><td colspan="3" style="text-align:center; color:var(--text-muted);">No processed items yet. Create one from Stock Conversion.</td></tr>';
        } else {
            processedItems.forEach(i => {
                const totalProduced = transactions
                    .filter(t => t.conversion && t.processedItemId == i.id)
                    .reduce((a, c) => a + c.outQty, 0);
                stockBody.insertAdjacentHTML('beforeend', `
                    <tr>
                        <td><strong>${escapeHtml(i.name)}</strong></td>
                        <td style="color:${i.qty < 5 ? 'var(--danger)' : 'var(--success)'}; font-weight:bold;">${i.qty} ${escapeHtml(i.uom)}</td>
                        <td>${totalProduced} ${escapeHtml(i.uom)}</td>
                    </tr>
                `);
            });
        }
    }

    // ---- Raw Purchase Report ----
    function onRprPeriodChange() {
        const sel = document.getElementById('rprPeriod').value;
        document.getElementById('rprCustomWrap').style.display = (sel === 'custom') ? 'block' : 'none';
        renderRawPurchaseReport();
    }

    function populateRawVarietyFilter() {
        const sel = document.getElementById('rprVariety');
        const prev = sel.value;
        sel.innerHTML = '<option value="">All Varieties</option>';
        stockItems.filter(i => i.rawMaterial).forEach(i => {
            sel.insertAdjacentHTML('beforeend', `<option value="${i.id}">${escapeHtml(i.name)}</option>`);
        });
        if (prev) sel.value = prev;
    }

    let rawPurchaseReportRowOrder = [];
    function renderRawPurchaseReport() {
        clearSelection('rawPurchaseReport');
        populateRawVarietyFilter();

        const range = periodRange(document.getElementById('rprPeriod').value,
                                  document.getElementById('rprFrom').value,
                                  document.getElementById('rprTo').value);
        const varietyId = document.getElementById('rprVariety').value;

        const rows = sortByDate(transactions
            .filter(t => t.type === 'RawPurchase' && inRange(t.date, range))
            .filter(t => !varietyId || (t.items[0] && t.items[0].itemId == varietyId)), 'rawPurchaseReport');

        const body = document.getElementById('rawPurchaseReportBody');
        body.innerHTML = '';
        let qtyTotal = 0, valueTotal = 0;

        if (rows.length === 0) {
            body.innerHTML = '<tr><td colspan="9" style="text-align:center; color:var(--text-muted);">No raw purchases in this period.</td></tr>';
        } else {
            rawPurchaseReportRowOrder = rows.map(t => t.id);
            rows.forEach(t => {
                const line = t.items[0] || {};
                qtyTotal += line.qty || 0;
                valueTotal += t.grandTotal;
                body.insertAdjacentHTML('beforeend', `
                    <tr style="cursor:pointer;" title="Open invoice">
                        <td class="no-print" data-select-col="rawPurchaseReport" style="display:none;" onclick="event.stopPropagation();">
                            <input type="checkbox" data-select-key="rawPurchaseReport" data-select-id="${t.id}" onchange="toggleRowSelection('rawPurchaseReport', ${t.id}, this.checked)">
                        </td>
                        <td onclick="printInvoice(${t.id})">${t.date}</td>
                        <td onclick="printInvoice(${t.id})">${escapeHtml(t.invNo)}</td>
                        <td style="color:var(--accent); text-decoration:underline;" onclick="event.stopPropagation(); openPartyLedgerFromReport(${t.partyId})" title="Open vendor ledger">${escapeHtml(t.partyName)}</td>
                        <td onclick="printInvoice(${t.id})">${escapeHtml(line.name || '-')}</td>
                        <td onclick="printInvoice(${t.id})">${line.qty || 0} ${escapeHtml(line.uom || '')}</td>
                        <td onclick="printInvoice(${t.id})">\u20B9${(line.inclRate || 0).toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>
                        <td onclick="printInvoice(${t.id})" style="font-weight:bold;">\u20B9${money(t.grandTotal)}${transportOf(t.id) > 0 ? `<div style="font-size:0.68rem; font-weight:400; color:var(--text-muted);">+ Transport \u20B9${money(transportOf(t.id))}</div>` : ''}</td>
                    </tr>
                `);
            });
        }

        document.getElementById('rprQtyTotal').innerText = qtyTotal.toLocaleString('en-IN');
        document.getElementById('rprValueTotal').innerText = `\u20B9${valueTotal.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
        document.getElementById('rprCount').innerText = rows.length;

        // Current raw stock on hand, per variety: purchased vs converted vs in stock
        const stockBody = document.getElementById('rawStockBody');
        stockBody.innerHTML = '';
        const rawItems = stockItems.filter(i => i.rawMaterial);
        if (rawItems.length === 0) {
            stockBody.innerHTML = '<tr><td colspan="4" style="text-align:center; color:var(--text-muted);">No raw varieties yet. Create one from Raw Purchase Entry.</td></tr>';
        } else {
            rawItems.forEach(i => {
                const totalPurchased = transactions
                    .filter(t => t.type === 'RawPurchase' && t.items[0] && t.items[0].itemId == i.id)
                    .reduce((a, c) => a + c.items[0].qty, 0);
                const totalConverted = transactions
                    .filter(t => t.conversion && t.rawItemId == i.id)
                    .reduce((a, c) => a + c.rawQty, 0);
                stockBody.insertAdjacentHTML('beforeend', `
                    <tr>
                        <td><strong>${escapeHtml(i.name)}</strong></td>
                        <td style="color:${i.qty < 5 ? 'var(--danger)' : 'var(--success)'}; font-weight:bold;">${i.qty} ${escapeHtml(i.uom)}</td>
                        <td>${totalPurchased} ${escapeHtml(i.uom)}</td>
                        <td>${totalConverted} ${escapeHtml(i.uom)}</td>
                    </tr>
                `);
            });
        }
    }


    document.getElementById('voucherTypeForm').addEventListener('submit', (e) => {
        e.preventDefault();
        const editId = document.getElementById('vtEditId').value;
        const name = document.getElementById('vtName').value.trim();
        const prefix = document.getElementById('vtPrefix').value.trim().toUpperCase();
        if (!name) return alert("Please enter a name for this voucher type.");
        if (!prefix) return alert("Please enter a voucher number prefix.");

        const data = {
            name: name,
            stockEffect: document.getElementById('vtStockEffect').value,
            gst: document.getElementById('vtGst').value,
            ledgerEffect: document.getElementById('vtLedgerEffect').value,
            requiresParty: document.getElementById('vtRequiresParty').value,
            usesCategory: document.getElementById('vtUsesCategory').value,
            prefix: prefix,
            inMainBooks: document.getElementById('vtInMainBooks').value
        };

        if (editId) {
            const vt = customVoucherTypes.find(v => v.id === editId);
            if (vt) Object.assign(vt, data);
            // Each voucher stores the type name it was made under, so a rename
            // has to be carried onto the existing vouchers (as Alter Unit does).
            let renamed = 0;
            transactions.forEach(t => {
                if (t.customVoucherTypeId === editId && t.customVoucherTypeName !== name) { t.customVoucherTypeName = name; renamed++; }
            });
            if (renamed) localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        } else {
            // The internal id is a stable slug derived from the name, used as
            // the <option value> in the Voucher Type dropdown and stored on
            // every transaction posted under this type.
            let slug = 'CT_' + name.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '');
            if (customVoucherTypes.some(v => v.id === slug)) slug += '_' + Date.now();
            customVoucherTypes.push({ id: slug, ...data });
        }
        localStorage.setItem('tally_mob_vouchertypes', JSON.stringify(customVoucherTypes));
        syncCloud();
        cancelVoucherTypeEdit();
        populateCustomVoucherTypeOptions();
        renderVoucherTypes();
    });

    function editVoucherType(id) {
        const vt = customVoucherTypes.find(v => v.id === id);
        if (!vt) return;
        document.getElementById('vtEditId').value = vt.id;
        document.getElementById('vtName').value = vt.name;
        document.getElementById('vtStockEffect').value = vt.stockEffect;
        document.getElementById('vtGst').value = vt.gst;
        document.getElementById('vtLedgerEffect').value = vt.ledgerEffect;
        document.getElementById('vtRequiresParty').value = vt.requiresParty || 'yes'; // older types created before this option existed still require a party, unchanged
        document.getElementById('vtUsesCategory').value = vt.usesCategory || 'no';
        document.getElementById('vtPrefix').value = vt.prefix;
        document.getElementById('vtInMainBooks').value = vt.inMainBooks;
        document.getElementById('vtPanelTitle').innerText = 'Edit Voucher Type';
        document.getElementById('vtSubmitBtn').innerText = 'Save Changes';
        document.getElementById('vtCancelBtn').style.display = 'block';
    }

    function cancelVoucherTypeEdit() {
        document.getElementById('voucherTypeForm').reset();
        document.getElementById('vtEditId').value = '';
        document.getElementById('vtPanelTitle').innerText = 'Voucher Types';
        document.getElementById('vtSubmitBtn').innerText = 'Create Voucher Type';
        document.getElementById('vtCancelBtn').style.display = 'none';
    }

    async function deleteVoucherType(id) {
        const used = transactions.some(t => t.customVoucherTypeId === id);
        if (used) return alert("Cannot delete a voucher type that already has entries posted under it.");
        const vt = customVoucherTypes.find(v => v.id === id);
        if (vt && await confirmAsync(`Delete voucher type "${vt.name}"?`)) {
            customVoucherTypes = customVoucherTypes.filter(v => v.id !== id);
            localStorage.setItem('tally_mob_vouchertypes', JSON.stringify(customVoucherTypes));
            syncCloud();
            populateCustomVoucherTypeOptions();
            renderVoucherTypes();
        }
    }

    // Keep the Post Voucher "Type" dropdown's custom optgroup in sync.
    function populateCustomVoucherTypeOptions() {
        const grp = document.getElementById('customTypeOptgroup');
        if (!grp) return;
        grp.innerHTML = '';
        customVoucherTypes.forEach(vt => {
            grp.insertAdjacentHTML('beforeend', `<option value="${vt.id}">${escapeHtml(vt.name)}</option>`);
        });
    }

    function stockEffectLabel(v) { return v === 'out' ? 'Reduces' : v === 'in' ? 'Increases' : 'None'; }
    function ledgerEffectLabel(v) { return v === 'debit' ? 'Debit' : v === 'credit' ? 'Credit' : 'None'; }

    function renderVoucherTypes() {
        const body = document.getElementById('voucherTypesBody');
        body.innerHTML = '';
        if (customVoucherTypes.length === 0) {
            body.innerHTML = '<tr><td colspan="9" style="text-align:center; color:var(--text-muted);">No custom voucher types yet. Create one above.</td></tr>';
            return;
        }
        customVoucherTypes.forEach(vt => {
            const count = transactions.filter(t => t.customVoucherTypeId === vt.id).length;
            const requiresParty = vt.requiresParty !== 'no'; // defaults to required, matching older types
            body.insertAdjacentHTML('beforeend', `
                <tr style="cursor:pointer;" onclick="openCustomVoucherList('${vt.id}')" title="View entries for this voucher type">
                    <td><strong>${escapeHtml(vt.name)}</strong> <span style="color:var(--text-muted); font-size:0.72rem;">(${count})</span></td>
                    <td>${stockEffectLabel(vt.stockEffect)}</td>
                    <td>${vt.gst === 'no' ? 'Nil GST' : 'Applicable'}</td>
                    <td>${ledgerEffectLabel(vt.ledgerEffect)}</td>
                    <td>${requiresParty ? 'Yes' : 'No'}</td>
                    <td>${vt.usesCategory === 'yes' ? 'Yes' : 'No'}</td>
                    <td>${escapeHtml(vt.prefix)}</td>
                    <td>${vt.inMainBooks === 'no' ? 'Off-book' : 'Yes'}</td>
                    <td style="display:flex; gap:6px;">
                        <button onclick="event.stopPropagation(); editVoucherType('${vt.id}')" style="padding:4px 10px; font-size:0.75rem; width:auto;">Edit</button>
                        <button onclick="event.stopPropagation(); deleteVoucherType('${vt.id}')" class="btn-danger" style="padding:4px 10px; font-size:0.75rem;">Delete</button>
                    </td>
                </tr>
            `);
        });
    }

    // ---- Entries posted under a specific custom voucher type ----
    let currentCustomTypeId = null;

    function openCustomVoucherList(typeId) {
        currentCustomTypeId = typeId;
        clearSelection('customVoucherList');
        const vt = customVoucherTypes.find(v => v.id === typeId);
        document.getElementById('cvListTitle').innerText = vt ? `${vt.name} — Entries` : 'Voucher Entries';
        openPanel('panelCustomVoucherList');
        renderCustomVoucherList();
    }

    function onCvPeriodChange() {
        const sel = document.getElementById('cvPeriod').value;
        document.getElementById('cvCustomWrap').style.display = (sel === 'custom') ? 'block' : 'none';
        renderCustomVoucherList();
    }

    let customVoucherListRowOrder = [];
    // Title for a voucher made from a custom voucher type: just the type's own
    // name. Off-book vouchers deliberately don't say so on the printout.
    function customVoucherTitle(txn) {
        const ct = customVoucherTypes.find(v => v.id == txn.customVoucherTypeId);
        return (txn.customVoucherTypeName || (ct && ct.name) || 'CUSTOM VOUCHER').toUpperCase();
    }

    function renderCustomVoucherList() {
        if (!currentCustomTypeId) return;
        const range = periodRange(document.getElementById('cvPeriod').value,
                                  document.getElementById('cvFrom').value,
                                  document.getElementById('cvTo').value);
        const rows = sortByDate(
            transactions.filter(t => t.customVoucherTypeId === currentCustomTypeId && inRange(t.date, range)),
            'customVoucherList'
        );

        const body = document.getElementById('customVoucherListBody');
        body.innerHTML = '';
        if (rows.length === 0) {
            body.innerHTML = '<tr><td colspan="7" style="text-align:center; color:var(--text-muted);">No entries in this period.</td></tr>';
            customVoucherListRowOrder = [];
            return;
        }
        customVoucherListRowOrder = rows.map(t => t.id);
        rows.forEach(t => {
            const lines = (t.items || []).map(it => `${escapeHtml(it.name)} (${it.qty} ${escapeHtml(it.uom)})`);
            // A long bill would make the row taller than the screen; show the first item and count the rest.
            const itemList = lines.length > 1 ? `<span title="${lines.join(', ').replace(/"/g, '&quot;')}">${lines[0]} <b>+${lines.length - 1} more</b></span>` : lines.join(', ');
            body.insertAdjacentHTML('beforeend', `
                <tr>
                    <td class="no-print" data-select-col="customVoucherList" style="display:none;">
                        <input type="checkbox" data-select-key="customVoucherList" data-select-id="${t.id}" onchange="toggleRowSelection('customVoucherList', ${t.id}, this.checked)">
                    </td>
                    <td>${t.date}</td>
                    <td>${escapeHtml(t.invNo)}</td>
                    <td style="color:var(--accent); text-decoration:underline; cursor:pointer;" onclick="openPartyLedgerFromReport(${t.partyId})" title="Open party ledger">${escapeHtml(t.partyName)}</td>
                    <td style="white-space:normal; max-width:170px;">${itemList}</td>
                    <td style="font-weight:bold;">\u20B9${money(t.grandTotal)}</td>
                    <td style="display:flex; gap:6px;">
                        <button onclick="printInvoice(${t.id})" class="btn-success" style="padding:4px 10px; font-size:0.72rem;">Invoice</button>
                        <button onclick="openEditModal(${t.id})" style="padding:4px 10px; font-size:0.72rem; width:auto;">Edit</button>
                        <button onclick="deleteTransaction(${t.id})" class="btn-danger" style="padding:4px 10px; font-size:0.72rem;">Delete</button>
                    </td>
                </tr>
            `);
        });
    }

    let optionalVouchersRowOrder = [];
    function renderOptional() {
        clearSelection('optionalVouchers');
        const optTxns = sortByDate(transactions.filter(t => t.optional), 'optionalVouchers');
        const body = document.getElementById('optionalBody');
        body.innerHTML = '';

        let salesTotal = 0, purchTotal = 0;
        optTxns.forEach(t => {
            if (t.type === 'OptionalSales') salesTotal += t.grandTotal;
            else purchTotal += t.grandTotal;
        });

        if (optTxns.length === 0) {
            body.innerHTML = '<tr><td colspan="8" style="text-align:center; color:var(--text-muted);">No optional vouchers yet. Post one from the voucher screen using "Optional Sale" / "Optional Purchase".</td></tr>';
        } else {
            optionalVouchersRowOrder = optTxns.map(t => t.id);
            optTxns.forEach(t => {
                const label = t.type === 'OptionalSales' ? 'Optional Sale' : 'Optional Purchase';
                const color = t.type === 'OptionalSales' ? 'var(--success)' : 'var(--pink)';
                // main summary row (click to open invoice)
                body.insertAdjacentHTML('beforeend', `
                    <tr>
                        <td class="no-print" data-select-col="optionalVouchers" style="display:none;">
                            <input type="checkbox" data-select-key="optionalVouchers" data-select-id="${t.id}" onchange="toggleRowSelection('optionalVouchers', ${t.id}, this.checked)">
                        </td>
                        <td>${t.date}</td>
                        <td style="color:${color}; font-weight:bold;">${label}</td>
                        <td>${escapeHtml(t.invNo)}</td>
                        <td style="color:var(--accent); text-decoration:underline; cursor:pointer;" onclick="openPartyLedgerFromReport(${t.partyId})" title="Open party ledger">${escapeHtml(t.partyName)}</td>
                        <td><button onclick="toggleOptItems(${t.id})" style="width:auto; padding:3px 10px; font-size:0.72rem; background:rgba(139,124,255,0.2); color:var(--text-main);">${t.items.length} item(s) &#9662;</button></td>
                        <td style="font-weight:bold;">\u20B9${money(t.grandTotal)}</td>
                        <td style="display:flex; gap:6px;"><button onclick="printInvoice(${t.id})" class="btn-success" style="padding:4px 10px; font-size:0.72rem;">Invoice</button><button onclick="openEditModal(${t.id})" style="padding:4px 10px; font-size:0.72rem; width:auto;">Edit</button><button onclick="deleteOptional(${t.id})" class="btn-danger" style="padding:4px 10px; font-size:0.72rem;">Delete</button></td>
                    </tr>
                `);
                // hidden inventory detail row
                let itemRows = t.items.map(it =>
                    `<div style="display:flex; justify-content:space-between; padding:3px 0; border-bottom:1px dashed var(--border);">
                        <span>${escapeHtml(it.name || 'Item')} <span style="color:var(--text-muted);">(${escapeHtml(it.hsn || '')})</span></span>
                        <span>${it.qty || 0} ${escapeHtml(it.uom || '')} &times; \u20B9${(typeof it.inclRate === 'number' ? it.inclRate : 0).toLocaleString('en-IN', {minimumFractionDigits: 2})} = <strong>\u20B9${(typeof it.lineTotal === 'number' ? it.lineTotal : 0).toLocaleString('en-IN', {minimumFractionDigits: 2})}</strong></span>
                    </div>`
                ).join('');
                if (t.narration) {
                    itemRows += `<div style="padding:6px 0 0; color:var(--text-muted); font-style:italic; font-size:0.78rem;">Narration: ${escapeHtml(t.narration)}</div>`;
                }
                body.insertAdjacentHTML('beforeend', `
                    <tr id="optItems-${t.id}" style="display:none; background:rgba(139,124,255,0.05);">
                        <td colspan="8" style="font-size:0.8rem;">
                            <div style="font-weight:600; color:var(--accent); margin-bottom:4px;">Inventory in this voucher</div>
                            ${itemRows}
                        </td>
                    </tr>
                `);
            });
        }

        document.getElementById('optSalesTotal').innerText = `\u20B9${salesTotal.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
        document.getElementById('optPurchTotal').innerText = `\u20B9${purchTotal.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
        document.getElementById('optCount').innerText = optTxns.length;
    }

    function toggleOptItems(txnId) {
        const row = document.getElementById('optItems-' + txnId);
        if (row) row.style.display = (row.style.display === 'none') ? 'table-row' : 'none';
    }

    async function deleteOptional(txnId) {
        if (!isAdmin() && !hasPermission('deleteVoucher')) return alert("Only an admin, or a user with 'Delete a voucher' turned on, can delete a voucher.");
        const txn = transactions.find(t => t.id == txnId);
        if (!txn) return;
        if (!(await confirmAsync(`Delete optional voucher ${txn.invNo}?`))) return;
        logAudit('Deleted', txn);
        transactions = transactions.filter(t => t.id != txnId);
        renumberSeriesAfterDelete(txn);
        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        syncCloud();
        renderOptional();
        render();
    }

    // Builds one invoice's printable HTML as a string, for the batch-print
    // job below. Deliberately reuses printInvoice() itself (the exact same
    // function a single-invoice view uses) rather than re-implementing its
    // layout logic — this guarantees a batch-printed invoice always looks
    // identical to printing that same invoice on its own, and never drifts
    // out of sync if printInvoice's rendering changes later.
    function buildInvoiceHtml(txnId) {
        const txn = transactions.find(t => t.id == txnId);
        if (!txn) return null;
        suppressInvoiceModalHistory = true;
        printInvoice(txnId); // populates the existing modal's DOM as usual
        suppressInvoiceModalHistory = false;
        const box = document.querySelector('#invoiceModal .invoice-box');
        if (!box) return null;
        const html = box.outerHTML;
        document.getElementById('invoiceModal').style.display = 'none';
        return html;
    }

    let currentPrintTxnId = null;
    // Batch PDF/print export (buildInvoiceHtml above) reuses this function
    // to render each invoice off-screen, without ever showing the modal to
    // the person — that pass shouldn't push a history entry, or the back
    // button would have to be pressed once per invoice in the batch.
    let suppressInvoiceModalHistory = false;
    // Scales the invoice preview down so a whole page fits the screen no
    // matter what the browser's page-zoom is set to. CSS can't undo page
    // zoom (it scales every unit equally), so this measures the real
    // rendered width against the space available and applies the ratio as
    // a transform. Preview only — the scale is stripped before any PDF
    // capture or print so output is never distorted (see setInvoiceScale
    // calls in the capture path).
    function fitInvoiceToScreen() {
        const modal = document.getElementById('invoiceModal');
        const box = modal && modal.querySelector('.invoice-box');
        if (!box) return;
        box.style.transform = '';
        box.style.transformOrigin = '';
        box.style.marginBottom = '';
        box.style.width = '';
        box.style.maxWidth = '';
        // Below this width the table starts cramming (item names breaking
        // one letter per line at high page-zoom); above it, laying the
        // invoice out any wider than a document naturally needs just
        // leaves a wide gap of empty space on a landscape screen. So the
        // box grows to use whatever room is genuinely available, between
        // those two bounds \u2014 it only falls back to a fixed width with a
        // scale-down when there ISN'T enough room to lay out naturally
        // (heavy pinch-zoom), which is the one case that actually needs it.
        const MIN_W = 420;
        const MAX_W = 640;
        const avail = modal.clientWidth - 20;
        if (!avail) return;
        if (avail >= MIN_W) {
            // Plenty of room \u2014 portrait or landscape \u2014 lay out naturally at
            // whatever width fits, capped so it never sprawls absurdly wide
            // on a tablet-sized screen.
            box.style.width = Math.min(avail, MAX_W) + 'px';
            box.classList.remove('inv-fixed');
            return;
        }
        // Genuinely cramped (e.g. the page is pinch-zoomed in): fixed
        // design width, scaled down as a whole, so columns stay readable
        // instead of wrapping letter-by-letter.
        box.style.width = MIN_W + 'px';
        box.classList.add('inv-fixed');
        const scale = avail / MIN_W;
        box.style.transformOrigin = 'top center';
        box.style.transform = 'scale(' + scale + ')';
        // A scaled element still reserves its original height, leaving a
        // large gap underneath — pull that back by the amount removed.
        box.style.marginBottom = (-box.offsetHeight * (1 - scale)) + 'px';
    }

    function clearInvoiceScale() {
        const box = document.querySelector('#invoiceModal .invoice-box');
        if (!box) return;
        const prev = { t: box.style.transform, o: box.style.transformOrigin,
                       m: box.style.marginBottom, w: box.style.width, mw: box.style.maxWidth };
        box.style.transform = '';
        box.style.transformOrigin = '';
        box.style.marginBottom = '';
        box.style.width = '';
        box.style.maxWidth = '';
        box.classList.remove('inv-fixed');
        return prev;
    }

    function restoreInvoiceScale(prev) {
        const box = document.querySelector('#invoiceModal .invoice-box');
        if (!box || !prev) return;
        box.style.transform = prev.t;
        box.style.transformOrigin = prev.o;
        box.style.marginBottom = prev.m;
        box.style.width = prev.w;
        box.style.maxWidth = prev.mw;
        if (prev.w) box.classList.add('inv-fixed');
    }

    window.addEventListener('resize', () => {
        const m = document.getElementById('invoiceModal');
        if (m && m.style.display === 'flex') fitInvoiceToScreen();
    });

    // Tap the dimmed area outside the invoice to close it. The check that
    // the tap landed on the overlay ITSELF (not a child) matters — without
    // it, any click inside the invoice bubbles up and closes it while you're
    // trying to use the Size or Style dropdowns. The invoice is a read-only
    // preview, so dismissing it can't lose any work.
    document.addEventListener('click', function (e) {
        const modal = document.getElementById('invoiceModal');
        if (!modal || modal.style.display !== 'flex') return;
        if (e.target === modal) closeInvoiceModal();
    });

    function closeInvoiceModal() { history.back(); }
    function closeInvoiceModalUI() {
        const m = document.getElementById('invoiceModal');
        if (!m) return;
        unlockBodyScroll();
        // Let the sheet slide back down before hiding it. If the browser
        // can't run the animation (reduced motion, or the element is
        // already hidden), fall through to hiding immediately so the modal
        // can never be left stuck on screen.
        if (m.style.display !== 'flex' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            m.style.display = 'none';
            m.classList.remove('sheet-closing');
            return;
        }
        m.classList.add('sheet-closing');
        setTimeout(() => {
            m.style.display = 'none';
            m.classList.remove('sheet-closing');
        }, 180);
    }
    // Rupees in words, Indian numbering (crore / lakh / thousand).
    // "prefix" lets the same routine produce both "INR ... Only" for the
    // chargeable amount and the paise-aware wording used for tax.
    function amountInWords(amount, prefix) {
        const abs = Math.abs(Number(amount) || 0);
        const n = Math.floor(abs);
        const paise = Math.round((abs - n) * 100);
        const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
            'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen',
            'Seventeen', 'Eighteen', 'Nineteen'];
        const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
        const two = v => v < 20 ? ones[v] : (tens[Math.floor(v / 10)] + (v % 10 ? ' ' + ones[v % 10] : ''));
        const three = v => {
            const hd = Math.floor(v / 100), r = v % 100;
            return (hd ? ones[hd] + ' Hundred' + (r ? ' ' : '') : '') + (r ? two(r) : '');
        };
        let out = '';
        const crore = Math.floor(n / 10000000);
        const lakh = Math.floor((n % 10000000) / 100000);
        const thou = Math.floor((n % 100000) / 1000);
        const rest = n % 1000;
        if (crore) out += three(crore) + ' Crore ';
        if (lakh) out += three(lakh) + ' Lakh ';
        if (thou) out += three(thou) + ' Thousand ';
        if (rest) out += three(rest);
        out = out.trim() || 'Zero';
        let words = (prefix || 'INR') + ' ' + out;
        if (paise) words += ' and ' + two(paise) + ' Paise';
        return words + ' Only';
    }

    // Which rate basis the invoice popup should use.
    //   'counter' (default) — the rate actually charged on the voucher.
    //   'master'            — the item's master rate at the time of sale,
    //                         i.e. exactly what the GST Liability report
    //                         computes its figures from.
    // Only the GST report opens invoices on the master basis; every other
    // route (Sales Statement, Invoices tile, Ledger, search) leaves this at
    // 'counter' so the customer-facing invoice is unchanged.
    let invoiceRateBasis = 'counter';
    let invoiceLastRateBasis = 'counter';
    // Which voucher the invoice popup is showing. There's a separate
    // currentInvoiceTxnId further down, but it lives in its own later
    // scope and isn't reachable from here.
    let openInvoiceTxnId = null;

    function printInvoiceFromGst(txnId) {
        invoiceRateBasis = 'master';
        printInvoice(txnId);
    }

    function printInvoice(txnId) {  
        const txn = transactions.find(t => t.id == txnId);  
        if (!txn) return;  
        currentPrintTxnId = txnId;
        // The Formal style and its picker were removed; every invoice now
        // prints in the Classic layout. The printFormalStyle() code is left
        // in place but unreachable, so nothing else had to be unpicked.
        const isJournalTxn = (txn.type === 'Journal');
        const partyObj = isJournalTxn ? null : parties.find(p => p.id == txn.partyId);
        const isCash = (txn.type === 'Payment' || txn.type === 'Receipt' || isCustomNoPartyType(txn.type));
        const isOptional = !!txn.optional;
        const isDN = !!txn.deliveryNote;

        document.getElementById('invDocTitle').innerText = isJournalTxn
            ? 'JOURNAL VOUCHER'
            : isCash
            ? (txn.type === 'Receipt' ? 'RECEIPT VOUCHER' : (isCustomNoPartyType(txn.type) ? (txn.customVoucherTypeName || 'EXPENSE VOUCHER').toUpperCase() : 'PAYMENT VOUCHER'))
            : isDN
                ? 'DELIVERY NOTE'
            : isOptional
                ? (txn.type === 'OptionalSales' ? 'OPTIONAL SALE (OFF-BOOK)' : 'OPTIONAL PURCHASE (OFF-BOOK)')
            : txn.customVoucherTypeId
                ? customVoucherTitle(txn)
                : 'TAX INVOICE';
        // A Delivery Note isn't an invoice and charges nothing, so calling
        // its number "Invoice No" and its value "Grand Total" contradicts
        // the disclaimer printed right below. Both labels adapt instead.
        const noLabel = document.getElementById('invNoLabel');
        if (noLabel) noLabel.innerText = isDN ? 'Challan No:' : 'Invoice No:';
        const totLabel = document.getElementById('invTotalLabel');
        if (totLabel) totLabel.innerText = isDN ? 'Value of Goods' : 'Grand Total';

        const rh = document.getElementById('invRateHead');
        if (rh) rh.innerText = (txn.rateMode === 'EXEMPT') ? 'Rate (Nil GST)' : 'Rate (Incl GST)';
        document.getElementById('invNo').innerText = txn.invNo;  
        // Every voucher's id is a Date.now() timestamp from when it was
        // created, so the creation time can be shown without needing a
        // separate stored field — works for vouchers created before this
        // was added too.
        const createdTime = txn.id ? new Date(Number(txn.id)).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }) : '';
        document.getElementById('invDate').innerText = txn.date + (createdTime ? ` \u00B7 ${createdTime}` : '');  
        document.getElementById('invParty').innerText = isJournalTxn
            ? `Dr ${txn.journalDebit ? txn.journalDebit.name : 'Unknown'}  /  Cr ${txn.journalCredit ? txn.journalCredit.name : 'Unknown'}`
            : txn.partyName;
        // "Billed To" only makes sense for an invoice-style voucher — a
        // Payment/Receipt/expense voucher didn't bill anyone, it paid or
        // received money, and a Journal entry has no single counterparty.
        const partyLabel = document.getElementById('invPartyLabel');
        if (partyLabel) {
            partyLabel.innerText = isJournalTxn
                ? 'Entry:'
                : isCash
                    ? (txn.type === 'Receipt' ? 'Received From:' : 'Paid To:')
                    : 'Billed To:';
        }  
        document.getElementById('invAddress').innerText = partyObj && partyObj.address ? `Address: ${partyObj.address}` : '';
        document.getElementById('invGstin').innerText = partyObj && partyObj.gstin ? `GSTIN: ${partyObj.gstin}` : '';

        const transportWrap = document.getElementById('invTransportWrap');
        if (isDN && (txn.driverName || txn.driverPhone || txn.vehicleNo || txn.vehicleType)) {
            const bits = [];
            if (txn.driverName) bits.push(`Driver: <strong>${escapeHtml(txn.driverName)}</strong>${txn.driverPhone ? ' (' + escapeHtml(txn.driverPhone) + ')' : ''}`);
            if (txn.vehicleNo) bits.push(`Vehicle: <strong>${escapeHtml(txn.vehicleNo)}</strong>${txn.vehicleType ? ' - ' + escapeHtml(txn.vehicleType) : ''}`);
            document.getElementById('invTransportDetails').innerHTML = bits.join(' &nbsp;|&nbsp; ');
            transportWrap.style.display = 'block';
        } else {
            transportWrap.style.display = 'none';
        }

        let itemsHtml = '';
        if (isJournalTxn) {
            const desc = `Debit: ${txn.journalDebit ? txn.journalDebit.name : 'Unknown'}  |  Credit: ${txn.journalCredit ? txn.journalCredit.name : 'Unknown'}`
                + (txn.narration ? ` — ${txn.narration}` : '');
            itemsHtml = `
                <tr>
                    <td style="border:1px solid #cbd5e1; padding:6px;" colspan="5">${escapeHtml(desc)}</td>
                    <td style="border:1px solid #cbd5e1; padding:6px;">\u20B9${money(txn.grandTotal)}</td>
                </tr>
            `;
        } else if (isCash) {
            const desc = `${txn.type} ${txn.type === 'Receipt' ? 'from' : 'to'} ${txn.partyName} via ${txn.accountName || 'Cash'}`
                + (txn.refInvoiceNo ? ` (Ref: ${txn.refInvoiceNo})` : '')
                + (txn.narration ? ` — ${txn.narration}` : '');
            itemsHtml = `
                <tr>
                    <td style="border:1px solid #cbd5e1; padding:6px;" colspan="5">${escapeHtml(desc)}</td>
                    <td style="border:1px solid #cbd5e1; padding:6px;">\u20B9${money(txn.grandTotal)}</td>
                </tr>
            `;
        } else {
            // Defensive rendering: older/imported transactions can carry line
            // items missing a field (e.g. inclRate/lineTotal) if the app's
            // item shape changed since they were saved, or a merged-in backup
            // came from an earlier version. A raw `undefined.toFixed()` used
            // to throw here, which aborted the WHOLE items loop silently and
            // left the invoice showing stale/blank rows from whatever was in
            // the modal before. Every field is now read safely with a
            // fallback so one bad row degrades gracefully instead of
            // breaking every row after it.
            const safeNum = (v) => (typeof v === 'number' && !isNaN(v)) ? v : 0;
            const safeText = (v, fallback) => (v === undefined || v === null || v === '') ? (fallback || '\u2014') : v;

            txn.items.forEach(it => {
                const rate = safeNum(it.inclRate);
                const lineTotal = (typeof it.lineTotal === 'number' && !isNaN(it.lineTotal)) ? it.lineTotal : rate * safeNum(it.qty);
                const taxableCell = (it.taxable != null && !isNaN(it.taxable)) ? `\u20B9${safeNum(it.taxable).toLocaleString('en-IN', {minimumFractionDigits: 2})}` : '\u2014';
                itemsHtml += `
                    <tr>  
                        <td style="border:1px solid #cbd5e1; padding:6px;">${escapeHtml(String(safeText(it.name, 'Item')))}</td>  
                        <td style="border:1px solid #cbd5e1; padding:6px;">${escapeHtml(String(safeText(it.hsn, '')))}</td>  
                        <td style="border:1px solid #cbd5e1; padding:6px;">${safeNum(it.qty)} ${escapeHtml(String(safeText(it.uom, '')))}</td>  
                        <td style="border:1px solid #cbd5e1; padding:6px;">\u20B9${rate.toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>  
                        <td style="border:1px solid #cbd5e1; padding:6px;">${taxableCell}</td>  
                        <td style="border:1px solid #cbd5e1; padding:6px;">\u20B9${lineTotal.toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>  
                    </tr>  
                `;
            });
        }
        document.getElementById('invItems').innerHTML = itemsHtml;

        let taxText;
        if (isCash) {
            taxText = 'No GST applicable on cash/bank vouchers.';
        } else if (isDN) {
            taxText = 'Delivery Note — dispatch record only. Not a tax invoice; no GST charged.';
        } else if (isOptional) {
            taxText = 'Optional voucher — off the main books. No GST recorded.';
        } else {
            if (txn.taxType === 'EXEMPT') {
                taxText = `Taxable Value: \u20B9${money(txn.taxable)}<br>Nil GST \u2014 no tax charged on this voucher.`;
            } else {
                taxText = `Taxable Value: \u20B9${money(txn.taxable)}<br>`;
                if (txn.taxType === 'INTER') {
                    taxText += `IGST: \u20B9${money(txn.totalTax)}`;
                } else {
                    taxText += `CGST: \u20B9${(txn.totalTax/2).toLocaleString('en-IN', {minimumFractionDigits: 2})} | SGST: \u20B9${(txn.totalTax/2).toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
                }
            }
        }

        document.getElementById('invTaxBreakdown').innerHTML = taxText;  
        document.getElementById('invGrandTotal').innerText = `\u20B9${money(txn.grandTotal)}`;  

        // Paid / Balance Due — only for real Sales and Purchase invoices,
        // where "money owed against this invoice" is a meaningful concept.
        // Reuses invoiceOutstanding(), the same figure Pending to
        // Receive/Pay already use, so this always agrees with the rest of
        // the app rather than being a second, possibly-drifting calculation.
        const paidBalanceWrap = document.getElementById('invPaidBalanceWrap');
        if (txn.type === 'Sales' || txn.type === 'Purchase') {
            const due = invoiceOutstanding(txn);
            const paid = Math.max(0, txn.grandTotal - due);
            document.getElementById('invPaidAmount').innerText = `\u20B9${paid.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
            document.getElementById('invBalanceDue').innerText = `\u20B9${due.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
            paidBalanceWrap.style.display = 'block';
        } else {
            paidBalanceWrap.style.display = 'none';
        }

        // ---- Formal Sales invoice layout ----
        // Strictly Sales-only. Every other voucher type falls through to the
        // classic layout above with nothing changed. Figures are taken from
        // the same txn, so the two layouts can never disagree.
        // Captured now, then reset immediately, so a single flagged open
        // can't leak into the next invoice opened from somewhere else.
        const rateBasis = invoiceRateBasis;
        invoiceLastRateBasis = rateBasis;   // the PDF builder reads this
        openInvoiceTxnId = txn.id;
        invoiceRateBasis = 'counter';

        const isFormalSale = (txn.type === 'Sales');
        const formalView = document.getElementById('invFormalView');
        const paperView = document.getElementById('invPaperView');
        if (isFormalSale) {
            formalView.style.display = '';
            paperView.style.display = 'none';

            const money2 = n => (Number(n) || 0).toLocaleString('en-IN',
                { minimumFractionDigits: 2, maximumFractionDigits: 2 });

            document.getElementById('fmSeller').innerText = 'Sarvadharani Seeds';
            document.getElementById('fmSellerAddr').innerText = getCompanyAddress() || '';
            const tinV = getCompanyTin();
            document.getElementById('fmSellerTin').innerText = tinV ? ('TIN No ' + tinV) : '';
            document.getElementById('fmSellerGstin').innerText = 'GSTIN/UIN: 21AFGFS0227N1Z2';
            const mob = getCompanyMobile();
            document.getElementById('fmSellerContact').innerText = mob ? ('Contact : ' + mob) : '';
            document.getElementById('fmSellerEmail').innerText = '';

            document.getElementById('fmInvNo').innerText = txn.invNo || '';
            document.getElementById('fmDate').innerText = txn.date || '';
            document.getElementById('fmDeliveryNote').innerHTML =
                txn.deliveryNoteNo ? escapeHtml(txn.deliveryNoteNo) : '&nbsp;';
            document.getElementById('fmPayTerms').innerHTML = '&nbsp;';

            document.getElementById('fmBuyer').innerText = txn.partyName || 'Retail Sale';
            document.getElementById('fmBuyerAddr').innerText = (partyObj && partyObj.address) ? partyObj.address : '';
            const bg = (partyObj && partyObj.gstin) ? String(partyObj.gstin).trim() : '';
            document.getElementById('fmBuyerGstin').innerText = bg ? ('GSTIN/UIN : ' + bg) : '';
            document.getElementById('fmBuyerState').innerText = 'State Name : Odisha, Code : 21';
            document.getElementById('fmPlaceOfSupply').innerText = 'Place of Supply : Odisha';

            const isExemptSale = (txn.taxType === 'EXEMPT');
            const isInterSale = (txn.taxType === 'INTER');

            let fmRows = '', fmTaxable = 0, fmTaxTotal = 0;
            const rateBuckets = {};
            const useMaster = (rateBasis === 'master');
            (txn.items || []).forEach((it, idx) => {
                const qty = it.qty || 0;
                // On the master basis, fall back to the counter rate only
                // where no snapshot exists (vouchers posted before that was
                // recorded) — matching reportTaxForSale() exactly, so this
                // invoice and the GST report can never disagree.
                const incl = useMaster
                    ? ((it.masterRateAtSale != null) ? it.masterRateAtSale : (it.inclRate || 0))
                    : (it.inclRate || 0);
                const gr = it.gstRate || 0;
                const excl = (!isExemptSale && gr > 0) ? incl / (1 + gr / 100) : incl;
                const lineTaxable = excl * qty;
                const lineTax = (!isExemptSale && gr > 0) ? (incl * qty) - lineTaxable : 0;
                fmTaxable += lineTaxable;
                fmTaxTotal += lineTax;
                if (!isExemptSale && gr > 0) {
                    if (!rateBuckets[gr]) rateBuckets[gr] = { taxable: 0, tax: 0 };
                    rateBuckets[gr].taxable += lineTaxable;
                    rateBuckets[gr].tax += lineTax;
                }
                fmRows += `<tr>
                    <td style="border:1px solid #000; padding:3px; text-align:center;">${idx + 1}</td>
                    <td style="border:1px solid #000; padding:3px; font-weight:600;">${escapeHtml(it.name || '')}</td>
                    <td style="border:1px solid #000; padding:3px; text-align:center;">${escapeHtml(it.hsn || '')}</td>
                    <td style="border:1px solid #000; padding:3px; text-align:center;">${isExemptSale ? '-' : gr + ' %'}</td>
                    <td style="border:1px solid #000; padding:3px; text-align:right; font-weight:600;">${qty} ${escapeHtml(it.uom || '')}</td>
                    <td style="border:1px solid #000; padding:3px; text-align:right;">${money2(incl)}</td>
                    <td style="border:1px solid #000; padding:3px; text-align:right;">${money2(excl)}</td>
                    <td style="border:1px solid #000; padding:3px; text-align:center;">${escapeHtml(it.uom || '')}</td>
                    <td style="border:1px solid #000; padding:3px; text-align:right; font-weight:600;">${money2(incl * qty)}</td>
                </tr>`;
            });
            document.getElementById('fmItems').innerHTML = fmRows;

            // Round-off is derived, not stored: the difference between the
            // voucher's actual total and the sum of its lines.
            const lineSum = fmTaxable + fmTaxTotal;
            // On the master basis the printed total must be the sum of the
            // lines shown — using the counter grand total instead would make
            // the invoice contradict its own figures and throw the whole
            // difference into Round Off.
            const shownTotal = useMaster ? lineSum : (Number(txn.grandTotal) || 0);
            const roundOff = useMaster ? 0 : (shownTotal - lineSum);
            const half = fmTaxTotal / 2;
            let footHtml = `<tr>
                <td colspan="8" style="border:1px solid #000; padding:3px; text-align:right;">Taxable Value</td>
                <td style="border:1px solid #000; padding:3px; text-align:right;">${money2(fmTaxable)}</td></tr>`;
            if (!isExemptSale && fmTaxTotal > 0.004) {
                if (isInterSale) {
                    footHtml += `<tr><td colspan="8" style="border:1px solid #000; padding:3px; text-align:right; font-style:italic;">IGST</td>
                        <td style="border:1px solid #000; padding:3px; text-align:right;">${money2(fmTaxTotal)}</td></tr>`;
                } else {
                    footHtml += `<tr><td colspan="8" style="border:1px solid #000; padding:3px; text-align:right; font-style:italic;">CGST</td>
                        <td style="border:1px solid #000; padding:3px; text-align:right;">${money2(half)}</td></tr>`;
                    footHtml += `<tr><td colspan="8" style="border:1px solid #000; padding:3px; text-align:right; font-style:italic;">SGST</td>
                        <td style="border:1px solid #000; padding:3px; text-align:right;">${money2(half)}</td></tr>`;
                }
            }
            if (Math.abs(roundOff) >= 0.005) {
                footHtml += `<tr><td colspan="8" style="border:1px solid #000; padding:3px; text-align:right; font-style:italic;">Round Off</td>
                    <td style="border:1px solid #000; padding:3px; text-align:right;">${money2(roundOff)}</td></tr>`;
            }
            footHtml += `<tr><td colspan="8" style="border:1px solid #000; padding:5px; text-align:right; font-weight:700;">Total</td>
                <td style="border:1px solid #000; padding:5px; text-align:right; font-weight:700;">\u20B9 ${money2(shownTotal)}</td></tr>`;
            document.getElementById('fmItemsFoot').innerHTML = footHtml;

            document.getElementById('fmAmountWords').innerText = amountInWords(shownTotal, 'INR');

            // Tax summary, grouped by GST rate — one row per rate actually
            // used, which is what a GST return expects.
            let taxRows = '';
            const rateKeys = Object.keys(rateBuckets).sort((a, b) => a - b);
            if (rateKeys.length === 0) {
                taxRows = `<tr><td colspan="6" style="border:1px solid #000; padding:4px; text-align:center;">Nil rated / exempt supply</td></tr>`;
            } else {
                rateKeys.forEach(k => {
                    const bk = rateBuckets[k];
                    const hRate = (Number(k) / 2);
                    const hAmt = bk.tax / 2;
                    taxRows += `<tr>
                        <td style="border:1px solid #000; padding:3px; text-align:right;">${money2(bk.taxable)}</td>
                        <td style="border:1px solid #000; padding:3px; text-align:center;">${isInterSale ? '-' : hRate + '%'}</td>
                        <td style="border:1px solid #000; padding:3px; text-align:right;">${isInterSale ? '-' : money2(hAmt)}</td>
                        <td style="border:1px solid #000; padding:3px; text-align:center;">${isInterSale ? '-' : hRate + '%'}</td>
                        <td style="border:1px solid #000; padding:3px; text-align:right;">${isInterSale ? '-' : money2(hAmt)}</td>
                        <td style="border:1px solid #000; padding:3px; text-align:right;">${money2(bk.tax)}</td></tr>`;
                });
                taxRows += `<tr style="font-weight:700;">
                    <td style="border:1px solid #000; padding:3px; text-align:right;">${money2(fmTaxable)}</td>
                    <td style="border:1px solid #000; padding:3px;"></td>
                    <td style="border:1px solid #000; padding:3px; text-align:right;">${isInterSale ? '-' : money2(half)}</td>
                    <td style="border:1px solid #000; padding:3px;"></td>
                    <td style="border:1px solid #000; padding:3px; text-align:right;">${isInterSale ? '-' : money2(half)}</td>
                    <td style="border:1px solid #000; padding:3px; text-align:right;">${money2(fmTaxTotal)}</td></tr>`;
            }
            document.getElementById('fmTaxRows').innerHTML = taxRows;
            document.getElementById('fmTaxWords').innerText =
                fmTaxTotal > 0.004 ? amountInWords(fmTaxTotal, 'INR') : 'Nil';

            const bankWrap = document.getElementById('fmBankWrap');
            const bName = getCompanyBankName(), bAcc = getCompanyBankAcc(), bIfsc = getCompanyBankIfsc();
            if (bName || bAcc || bIfsc) {
                document.getElementById('fmBankHolder').innerText = 'Sarvadharani Seeds';
                document.getElementById('fmBankName').innerText = bName || '';
                document.getElementById('fmBankAcc').innerText = bAcc || '';
                document.getElementById('fmBankIfsc').innerText = bIfsc || '';
                bankWrap.style.display = '';
            } else {
                bankWrap.style.display = 'none';
            }
            document.getElementById('fmForCompany').innerText = 'for Sarvadharani Seeds';
        } else {
            formalView.style.display = 'none';
            paperView.style.display = '';
        }

        const narrWrap = document.getElementById('invNarrationWrap');
        // Narration shows on EVERY voucher type that has one. The !isCash
        // guard here specifically excluded Payment and Receipt \u2014 which are
        // arguably where a narration matters most, since a cash voucher has
        // no line items to explain what it was for.
        if (txn.narration) {
            document.getElementById('invNarrationText').innerText = txn.narration;
            narrWrap.style.display = 'block';
        } else {
            narrWrap.style.display = 'none';
        }

        // ---- Compact card view (screen only) ----
        // Built from the same txn as the paper layout, so the two can never
        // disagree; the paper version stays untouched for printing.
        try {
            const box = document.querySelector('#invoiceModal .invoice-box');
            if (box) box.classList.add('screen-view');
            const cardNo = document.getElementById('ivcNo');
            if (cardNo) {
                cardNo.innerText = (txn.invNo || '').split('/').pop() || txn.invNo || '';
                document.getElementById('ivcDate').innerText = txn.date || '';
                document.getElementById('ivcPartyLabel').innerText =
                    isJournalTxn ? 'Entry' : isCash ? (txn.type === 'Receipt' ? 'Received from' : 'Paid to') : 'Billed to';
                document.getElementById('ivcParty').innerText =
                    document.getElementById('invParty').innerText;

                const cardItems = document.getElementById('ivcItems');
                if (Array.isArray(txn.items) && txn.items.length) {
                    cardItems.innerHTML = txn.items.map(it => {
                        const line = (it.total != null) ? it.total : ((it.qty || 0) * (it.inclRate || 0));
                        return `<div class="ivc-item">
                            <div class="t"><span>${escapeHtml(it.name || '')}</span><span>\u20B9${(line || 0).toLocaleString('en-IN', {minimumFractionDigits: 2})}</span></div>
                            <div class="b">${it.qty || 0} ${escapeHtml(it.uom || '')} \u00d7 \u20B9${(it.inclRate || 0).toLocaleString('en-IN', {minimumFractionDigits: 2})}</div>
                        </div>`;
                    }).join('');
                } else {
                    // Cash vouchers and journals carry no line items.
                    cardItems.innerHTML = `<div class="ivc-item"><div class="t">
                        <span>${escapeHtml(txn.accountName || txn.type || '')}</span>
                        <span>\u20B9${(txn.grandTotal || 0).toLocaleString('en-IN', {minimumFractionDigits: 2})}</span></div></div>`;
                }
                document.getElementById('ivcTotal').innerText =
                    '\u20B9' + (txn.grandTotal || 0).toLocaleString('en-IN', {minimumFractionDigits: 2});

                // Mirror the Paid/Due figures the paper view already computed.
                const paidWrap = document.getElementById('invPaidBalanceWrap');
                const dueWrap = document.getElementById('ivcDueWrap');
                if (paidWrap && paidWrap.style.display !== 'none') {
                    dueWrap.style.display = 'flex';
                    document.getElementById('ivcPaid').innerText = 'Paid ' + document.getElementById('invPaidAmount').innerText;
                    const dueEl = document.getElementById('ivcDue');
                    dueEl.innerText = 'Due ' + document.getElementById('invBalanceDue').innerText;
                    dueEl.style.color = '#c0392b';
                } else {
                    dueWrap.style.display = 'none';
                }

                const narrWrapEl = document.getElementById('invNarrationWrap');
                const cardNarr = document.getElementById('ivcNarrWrap');
                if (narrWrapEl && narrWrapEl.style.display !== 'none') {
                    cardNarr.style.display = '';
                    document.getElementById('ivcNarr').innerText = document.getElementById('invNarrationText').innerText;
                } else {
                    cardNarr.style.display = 'none';
                }
            }
        } catch (e) { console.error('Card view build failed:', e); }

        // e-Way Bill is only meaningful for a Sales invoice — it accompanies
        // goods being dispatched. Hiding it on Payments/Receipts/Purchases
        // avoids generating a JSON that has nothing to describe.
        const ewayBtn = document.getElementById('ewayBtn');
        if (ewayBtn) ewayBtn.style.display = (txn.type === 'Sales') ? '' : 'none';

        document.getElementById('invoiceModal').style.display = 'flex';
        if (!suppressInvoiceModalHistory) lockBodyScroll();  
        // Let layout settle, then shrink to fit if page zoom made it wider
        // than the screen.
        setTimeout(fitInvoiceToScreen, 30);
        if (!suppressInvoiceModalHistory) navPushState(closeInvoiceModalUI);
    }  

    // ------------- SECTION 7: LEDGER LOGIC -------------
    // ================================================================
    // UNIFIED LEDGER SEARCH (Tally-style "go to Ledgers, type what you
    // want"). One search box covers every party, every cash/bank account,
    // and every voucher-type register (all Sales, all Purchases, all
    // Payments, all Receipts, plus any custom voucher types) as its own
    // searchable "ledger". Selecting one opens the same statement table,
    // with Edit/Delete already wired into every row.
    // ================================================================

    // The fixed set of voucher-type "ledgers" that behave like a combined
    // register across every party, rather than one specific party/account.
    function voucherTypeLedgers() {
        const base = [
            { kind: 'saleAll', id: 'Sales', label: 'Sales (All Parties)' },
            { kind: 'purchaseAll', id: 'Purchase', label: 'Purchases (All Parties)' },
            { kind: 'paymentAll', id: 'Payment', label: 'Payments (All Parties)' },
            { kind: 'receiptAll', id: 'Receipt', label: 'Receipts (All Parties)' }
        ];
        customVoucherTypes.forEach(vt => {
            base.push({ kind: 'customAll', id: vt.id, label: `${vt.name} (All Parties)` });
        });
        return base;
    }

    function renderLedgerSearchResults() {
        const raw = (document.getElementById('ledgerSearchInput').value || '').trim();
        const box = document.getElementById('ledgerSearchResults');

        // Once a ledger is open, openLedgerStatement() writes its full label
        // back into this box — e.g. "Mahalakshmi traders (Vendor)". That
        // trailing qualifier isn't part of any party or account name, so
        // searching the raw text found nothing and showed "No matching
        // ledger" directly above the ledger it had just opened. Match on the
        // name only, ignoring the qualifier the app added itself.
        const q = raw.replace(/\s*\([^)]*\)\s*$/, '').trim().toLowerCase();

        const matches = [];
        parties.forEach(p => {
            if (!q || p.name.toLowerCase().includes(q)) {
                matches.push({ kind: 'party', id: p.id, label: p.name, sub: `${p.type} Ledger` });
            }
        });
        accounts.forEach(a => {
            if (!q || a.name.toLowerCase().includes(q)) {
                matches.push({ kind: 'account', id: a.id, label: a.name, sub: `${a.type} Account` });
            }
        });
        voucherTypeLedgers().forEach(v => {
            if (!q || v.label.toLowerCase().includes(q)) {
                matches.push({ kind: v.kind, id: v.id, label: v.label, sub: 'Voucher Register' });
            }
        });

        // Alphabetical, so a name is found where you'd expect it rather
        // than wherever it happened to be created.
        matches.sort((a, b) => String(a.label || '').localeCompare(String(b.label || ''), 'en', { sensitivity: 'base' }));

        if (matches.length === 0) {
            box.innerHTML = '<div style="padding:12px; color:var(--text-muted); font-size:0.85rem;">No matching ledger. Try a party name, an account name, or a voucher type like "Sales".</div>';
            box.style.display = 'block';
            return;
        }

        box.innerHTML = `
            <table>
                <tbody>
                    ${matches.slice(0, 40).map(m => `
                        <tr style="cursor:pointer;" onclick="selectLedger('${m.kind}', ${typeof m.id === 'number' ? m.id : `'${escapeHtml(String(m.id))}'`})">
                            <td><strong>${escapeHtml(m.label)}</strong></td>
                            <td style="color:var(--text-muted); font-size:0.78rem;">${escapeHtml(m.sub)}</td>
                        </tr>
                    `).join('')}
                </tbody>
            </table>
        `;
        // Never overlay the results list on top of an already-open ledger
        // statement — that produced the confusing stacked view where the
        // full ledger list sat above a statement that was still displayed.
        // With a ledger open, results only appear once something is
        // actually typed to search for.
        // Opening a ledger writes its own name back into the search box
        // (e.g. "Mahalakshmi traders (Vendor)"), so the query is rarely
        // empty here. What matters is whether the text still describes the
        // ledger already on screen \u2014 if so, showing a results list over
        // it is pure noise, and produced the stacked view where the whole
        // ledger list sat on top of an open statement. The list returns as
        // soon as the text is actually changed to search for something else.
        // `q` already has the "(Vendor)" style qualifier stripped, and it
        // is compared against the matches below. If the only thing the box
        // would show is the ledger that's ALREADY open, hide it instead —
        // that's what produced the stacked view of a full ledger list
        // sitting on top of an open statement. Typing anything different
        // brings the list straight back.
        const wrapEl = document.getElementById('ledgerActiveWrap');
        const ledgerOpen = wrapEl && wrapEl.style.display === 'block' && lastLedger;
        const onlyShowsCurrent = ledgerOpen && matches.length === 1
            && String(matches[0].kind) === String(lastLedger.kind)
            && String(matches[0].id) === String(lastLedger.id);
        box.style.display = onlyShowsCurrent ? 'none' : 'block';
    }

    function selectLedger(kind, id) {
        document.getElementById('ledgerSearchResults').style.display = 'none';
        document.getElementById('ledgerActiveWrap').style.display = 'block';
        // Left at whatever the dropdown defaults to (This Month) rather
        // than forced to All Time, so opening a ledger matches every other
        // report's default period.
        document.getElementById('ledCustomWrap').style.display = 'none';
        document.getElementById('ledRowFilter').value = '';
        pageStateFor('ledgerStatement').page = 1;
        openLedgerStatement(kind, id);
    }

    function closeActiveLedger() {
        document.getElementById('ledgerActiveWrap').style.display = 'none';
        // The statement itself lives in its own container and was being
        // left behind — so choosing a different ledger cleared the filters
        // but the previous ledger's rows stayed on screen underneath the
        // search list, looking like two ledgers open at once.
        document.getElementById('ledgerPrintArea').style.display = 'none';
        document.getElementById('ledgerSearchInput').value = '';
        document.getElementById('ledgerSearchResults').style.display = 'none';
        document.getElementById('ledRowFilter').value = '';
        lastLedger = null;
    }

    // Close the ledger search results dropdown when tapping/clicking
    // anywhere outside the search box or the dropdown itself.
    document.addEventListener('click', function(e) {
        const input = document.getElementById('ledgerSearchInput');
        const results = document.getElementById('ledgerSearchResults');
        if (!input || !results) return;
        if (results.style.display === 'none') return;
        if (e.target === input || input.contains(e.target) || results.contains(e.target)) return;
        results.style.display = 'none';
    });

    // ---------- Global Search ----------
    // One box that finds a party, an item, an invoice number, an
    // amount, or narration text across the whole app — so a person
    // doesn't need to already know which report a voucher lives in.
    function openGlobalSearch() {
        navPushState(closeGlobalSearchUI);
        document.getElementById('globalSearchModal').style.display = 'flex';
        lockBodyScroll();
        const input = document.getElementById('globalSearchInput');
        input.value = '';
        renderGlobalSearchResults();
        setTimeout(() => input.focus(), 50);
    }
    function closeGlobalSearch() { history.back(); }
    function closeGlobalSearchUI() {
        document.getElementById('globalSearchModal').style.display = 'none';
        unlockBodyScroll();
    }
    function renderGlobalSearchResults() {
        const raw = document.getElementById('globalSearchInput').value.trim();
        const box = document.getElementById('globalSearchResults');
        if (!raw) {
            box.innerHTML = '<div class="party-ac-empty">Start typing to search parties, items, invoice numbers, amounts or narration.</div>';
            return;
        }
        const q = raw.toLowerCase();
        const qNum = parseFloat(raw.replace(/,/g, ''));
        const isAmountQuery = !isNaN(qNum) && /^[0-9.,]+$/.test(raw);

        const partyMatches = parties.filter(p =>
            (p.name || '').toLowerCase().includes(q) || (p.phone || '').includes(raw)
        ).slice(0, 8);

        const itemMatches = stockItems.filter(s => (s.name || '').toLowerCase().includes(q)).slice(0, 8);

        const txnMatches = transactions.filter(t => {
            if ((t.invNo || '').toLowerCase().includes(q)) return true;
            if ((t.narration || '').toLowerCase().includes(q)) return true;
            if ((t.partyName || '').toLowerCase().includes(q)) return true;
            if (isAmountQuery && Math.abs((t.grandTotal || 0) - qNum) < 0.005) return true;
            return false;
        }).sort((a, b) => b.id - a.id).slice(0, 15);

        if (!partyMatches.length && !itemMatches.length && !txnMatches.length) {
            box.innerHTML = '<div class="party-ac-empty">No matches for "' + escapeHtml(raw) + '".</div>';
            return;
        }

        let html = '';
        if (partyMatches.length) {
            html += '<div class="section-label" style="margin-top:0;">Parties</div>';
            partyMatches.forEach(p => {
                html += `<div class="party-ac-item" onclick="navPendingAfterBack = () => openPartyLedgerFromReport(${p.id}); closeGlobalSearch();">
                    ${escapeHtml(p.name)} <span style="color:var(--text-muted); font-size:0.8em;">(${escapeHtml(p.type)})</span>
                </div>`;
            });
        }
        if (itemMatches.length) {
            html += '<div class="section-label">Items</div>';
            itemMatches.forEach(s => {
                html += `<div class="party-ac-item" onclick="navPendingAfterBack = () => { openPanel('panelItem'); editItem(${s.id}); }; closeGlobalSearch();">
                    ${escapeHtml(s.name)} <span style="color:var(--text-muted); font-size:0.8em;">Qty: ${s.qty}</span>
                </div>`;
            });
        }
        if (txnMatches.length) {
            html += '<div class="section-label">Vouchers</div>';
            txnMatches.forEach(t => {
                html += `<div class="party-ac-item" onclick="navPendingAfterBack = () => printInvoice(${t.id}); closeGlobalSearch();">
                    <div style="display:flex; justify-content:space-between; gap:10px;">
                        <span><strong>${escapeHtml(t.invNo || t.type || '')}</strong> &mdash; ${escapeHtml(t.partyName || t.type || '')}</span>
                        <span style="font-family:'JetBrains Mono', monospace; white-space:nowrap;">&#8377;${(t.grandTotal || 0).toLocaleString('en-IN', {minimumFractionDigits: 2})}</span>
                    </div>
                    ${t.narration ? `<div style="font-size:0.75rem; color:var(--text-muted); margin-top:2px;">${escapeHtml(t.narration)}</div>` : ''}
                </div>`;
            });
        }
        box.innerHTML = html;
    }

    // Jump from anywhere in Reports straight to a party's ledger statement,
    // opening the Party Ledger panel and resetting its period to All Time
    // (the report the person came from may have used a narrower period).
    function openPartyLedgerFromReport(partyId) {
        if (!partyId) return;
        openPanel('panelLedger');
        selectLedger('party', partyId);
    }

    // Jump from anywhere in Reports straight to a Cash/Bank account's ledger.
    function openAccountLedgerFromReport(accountId) {
        if (!accountId) return;
        openPanel('panelLedger');
        selectLedger('account', accountId);
    }

    function onLedPeriodChange() {
        const sel = document.getElementById('ledPeriod').value;
        document.getElementById('ledCustomWrap').style.display = (sel === 'custom') ? 'block' : 'none';
        refreshLedgerView();
    }

    // Re-draw the currently open ledger with the chosen period.
    function refreshLedgerView() {
        if (lastLedger) openLedgerStatement(lastLedger.kind, lastLedger.id);
    }

    function currentLedgerRange() {
        const preset = document.getElementById('ledPeriod').value;
        return periodRange(preset, document.getElementById('ledFrom').value,
                                   document.getElementById('ledTo').value);
    }

    function periodLabel(preset, range) {
        if (!range) return 'All Time';
        const f = range.from ? range.from.toISOString().slice(0, 10) : '...';
        const t = range.to ? range.to.toISOString().slice(0, 10) : '...';
        return `Period: ${f} to ${t}`;
    }

    // Opens a full ledger statement for either a Party ('party') or a
    // Cash/Bank Account ('account'). Used by the Party Ledger tile as well
    // as by drilling into a Ledger Group's list of ledgers. Each row shown
    // includes inventory detail for Sales/Purchase (Party ledgers) and is
    // clickable to open that transaction's underlying voucher/invoice.
    let lastLedger = null;
    let ledgerCurrentRowOrder = [];
    // Determines a single transaction's Debit/Credit contribution to the
    // ledger currently being viewed (a party, an account, or an aggregate
    // "All Parties" register). Shared by the full-dataset totals pass and
    // the paginated row-rendering pass below, so the two can never drift
    // out of sync with each other — the same rule decides both.
    function ledgerTxnDebitCredit(txn, id, isAggregate, isAccount) {
        let debit = 0, credit = 0;
        if (isAggregate) {
            if (txn.type === 'Sales' || txn.type === 'Receipt') debit = txn.grandTotal;
            else credit = txn.grandTotal;
        } else if (isAccount) {
            if (txn.type === 'Journal') {
                if (txn.journalDebit && txn.journalDebit.kind === 'account' && txn.journalDebit.id == id) debit = txn.grandTotal;
                else if (txn.journalCredit && txn.journalCredit.kind === 'account' && txn.journalCredit.id == id) credit = txn.grandTotal;
            } else if (txn.type === 'Receipt') {
                debit = txn.grandTotal;
            } else if (txn.type === 'Payment' || isCustomNoPartyType(txn.type)) {
                credit = txn.grandTotal;
            }
        } else {
            if (txn.type === 'Journal') {
                if (txn.journalDebit && txn.journalDebit.kind === 'party' && txn.journalDebit.id == id) debit = txn.grandTotal;
                else if (txn.journalCredit && txn.journalCredit.kind === 'party' && txn.journalCredit.id == id) credit = txn.grandTotal;
            } else if (txn.type === 'Sales') {
                debit = txn.grandTotal;
            } else if (txn.type === 'Purchase' || txn.type === 'RawPurchase') {
                credit = txn.grandTotal;
            } else if (txn.type === 'Payment') {
                debit = txn.grandTotal;
            } else if (txn.type === 'Receipt') {
                credit = txn.grandTotal;
            } else if (txn.customVoucherTypeId && txn.inMainBooks) {
                if (txn.ledgerEffect === 'debit') debit = txn.grandTotal;
                else if (txn.ledgerEffect === 'credit') credit = txn.grandTotal;
            }
        }
        return { debit, credit };
    }

    function openLedgerStatement(kind, id) {
        clearSelection('ledgerStatement');
        lastLedger = { kind, id };
        const isAccount = (kind === 'account');
        const isAggregate = (kind === 'saleAll' || kind === 'purchaseAll' || kind === 'paymentAll' || kind === 'receiptAll' || kind === 'customAll');
        let headerText = '';
        let ledgerTxns = [];

        const range = currentLedgerRange();
        document.getElementById('ledgerPeriodLabel').innerText =
            periodLabel(document.getElementById('ledPeriod').value, range);

        if (isAggregate) {
            // A combined register across every party — e.g. "Sales (All
            // Parties)" — rather than one specific counterparty's ledger.
            let wantType = id;
            let label = id;
            if (kind === 'customAll') {
                const vt = customVoucherTypes.find(v => v.id === id);
                label = vt ? vt.name : id;
            } else {
                label = { Sales: 'Sales', Purchase: 'Purchases', Payment: 'Payments', Receipt: 'Receipts' }[id] || id;
            }
            headerText = `${label} (All Parties)`;
            ledgerTxns = transactions.filter(t => {
                if (!inRange(t.date, range)) return false;
                if (kind === 'customAll') return t.customVoucherTypeId === id;
                if (kind === 'purchaseAll') return t.type === 'Purchase' || t.type === 'RawPurchase';
                return t.type === wantType;
            });
        } else if (isAccount) {
            const acc = accounts.find(a => a.id == id);
            if (!acc) return;
            headerText = `${acc.name} (${acc.type})`;
            const asOf = acc.openingAsOf || '2000-01-01';
            ledgerTxns = transactions.filter(t => inRange(t.date, range) && t.date >= asOf && (
                t.accountId == id ||
                (t.type === 'Journal' && ((t.journalDebit && t.journalDebit.kind === 'account' && t.journalDebit.id == id)
                    || (t.journalCredit && t.journalCredit.kind === 'account' && t.journalCredit.id == id)))
            ));
        } else {
            const party = parties.find(p => p.id == id);
            if (!party) return;
            headerText = `${party.name} (${party.type})`;
            const asOf = party.openingAsOf || '2000-01-01';
            ledgerTxns = transactions.filter(t => inRange(t.date, range) && t.date >= asOf
                && !(t.customVoucherTypeId && t.inMainBooks === false)
                && (
                    t.partyId == id ||
                    (t.type === 'Journal' && ((t.journalDebit && t.journalDebit.kind === 'party' && t.journalDebit.id == id)
                        || (t.journalCredit && t.journalCredit.kind === 'party' && t.journalCredit.id == id)))
                )
            );
        }
        // Quick "+" to post a voucher straight from this ledger — only
        // meaningful for one specific party/account, not an aggregate
        // register like "Sales (All Parties)" which has no single ledger
        // to pre-fill.
        const smsBtn = document.getElementById('ledgerSmsBtn');
        if (smsBtn) smsBtn.style.display = (kind === 'party' && partyBalance(id) > 0.005) ? 'block' : 'none';
        const addBtn = document.getElementById('ledgerAddVoucherBtn');
        if (addBtn) addBtn.style.display = isAggregate ? 'none' : 'inline-flex';

        document.getElementById('ledgerHeaderDetails').innerText = headerText;
        document.getElementById('ledgerAccountLabel').innerText = isAggregate ? 'Voucher Register' : 'Ledger Account';
        document.getElementById('ledgerSearchInput').value = headerText;

        // Free-text filter within whatever's currently loaded — voucher
        // number, counterparty name, or an item name in the line items.
        // Genuinely useful once a ledger (especially an aggregate "All
        // Sales"/"All Purchases" register) has months of history.
        const totalBeforeFilter = ledgerTxns.length;
        const filterQ = (document.getElementById('ledRowFilter').value || '').trim().toLowerCase();
        if (filterQ) {
            ledgerTxns = ledgerTxns.filter(t => {
                if ((t.invNo || '').toLowerCase().includes(filterQ)) return true;
                if ((t.partyName || '').toLowerCase().includes(filterQ)) return true;
                if ((t.narration || '').toLowerCase().includes(filterQ)) return true;
                if ((t.items || []).some(it => (it.name || '').toLowerCase().includes(filterQ))) return true;
                return false;
            });
            document.getElementById('ledgerFilterLabel').innerText =
                `Showing ${ledgerTxns.length} of ${totalBeforeFilter} matching "${document.getElementById('ledRowFilter').value.trim()}"`;
        } else {
            document.getElementById('ledgerFilterLabel').innerText = '';
        }

        const tbody = document.getElementById('partyLedgerBody');
        const tfoot = document.getElementById('partyLedgerFoot');
        tbody.innerHTML = '';
        tfoot.innerHTML = '';

        ledgerTxns = sortByDate(ledgerTxns, 'ledgerStatement');

        let totalDebit = 0;
        let totalCredit = 0;

        // Opening Balance: whatever this ledger's running balance was as of
        // the moment before this statement's period starts (the active
        // Financial Year's Apr 1 by default, or the chosen period's start
        // date if the user picked a different one, or the manual opening
        // if "All Time" is selected). Always shown — including a plain
        // ₹0.00 row when there's genuinely no prior balance — so opening
        // balance behaves the same for every ledger and party rather than
        // silently disappearing when there's nothing to carry forward.
        const openingCutoff = (range && range.from) ? dateToYMD(range.from) : null;

        // "Exclude" leaves the opening balance out of BOTH the row and the
        // totals, so the statement shows only what moved in the period and
        // the closing figure is the period's net movement. Leaving it out
        // of the row but still inside the totals would give a closing
        // balance the listed rows can't add up to.
        const openingModeEl = document.getElementById('ledOpeningMode');
        const includeOpening = !openingModeEl || openingModeEl.value !== 'exclude';
        if (!includeOpening) {
            const lbl = document.getElementById('ledgerFilterLabel');
            if (lbl) lbl.innerText += (lbl.innerText ? ' \u2022 ' : '')
                + 'Opening balance excluded \u2014 figures below show movement in this period only.';
        }

        if (!includeOpening) {
            // nothing to draw or add
        } else if (isAccount) {
            const acc = accounts.find(a => a.id == id);
            const asOf = acc.openingAsOf || '2000-01-01';
            const cutoff = openingCutoff || asOf; // no explicit period start -> just the manual base, no txns folded in
            const opening = accountBalanceAsOf(id, cutoff);
            if (asOf !== '2000-01-01') {
                document.getElementById('ledgerFilterLabel').innerText +=
                    (document.getElementById('ledgerFilterLabel').innerText ? ' \u2022 ' : '') +
                    `Opening Balance reflects everything up to ${cutoff} (manual opening carried forward from ${asOf}) — those vouchers aren't listed again below.`;
            } else if (openingCutoff) {
                document.getElementById('ledgerFilterLabel').innerText +=
                    (document.getElementById('ledgerFilterLabel').innerText ? ' \u2022 ' : '') +
                    `Opening Balance reflects everything before ${cutoff} — those vouchers aren't listed again below.`;
            }
            if (opening > 0) totalDebit += opening;
            else if (opening < 0) totalCredit += Math.abs(opening);
            tbody.insertAdjacentHTML('beforeend', `
                <tr>
                    <td style="vertical-align:top;">-</td>
                    <td><strong>Opening Balance</strong></td>
                    <td style="vertical-align:top;">-</td>
                    <td style="vertical-align:top;">-</td>
                    <td style="vertical-align:top;">${opening > 0 ? opening.toLocaleString('en-IN', {minimumFractionDigits: 2}) : (opening === 0 ? '0.00' : '')}</td>
                    <td style="vertical-align:top;">${opening < 0 ? Math.abs(opening).toLocaleString('en-IN', {minimumFractionDigits: 2}) : ''}</td>
                    <td style="vertical-align:top;">-</td>
                </tr>
            `);
        } else if (!isAggregate && includeOpening) {
            const party = parties.find(p => p.id == id);
            const asOf = party.openingAsOf || '2000-01-01';
            const cutoff = openingCutoff || asOf;
            const opening = partyBalanceAsOf(id, cutoff);
            if (asOf !== '2000-01-01') {
                document.getElementById('ledgerFilterLabel').innerText +=
                    (document.getElementById('ledgerFilterLabel').innerText ? ' \u2022 ' : '') +
                    `Opening Balance reflects everything up to ${cutoff} (manual opening carried forward from ${asOf}) — those vouchers aren't listed again below.`;
            } else if (openingCutoff) {
                document.getElementById('ledgerFilterLabel').innerText +=
                    (document.getElementById('ledgerFilterLabel').innerText ? ' \u2022 ' : '') +
                    `Opening Balance reflects everything before ${cutoff} — those vouchers aren't listed again below.`;
            }
            if (opening > 0) totalDebit += opening;
            else if (opening < 0) totalCredit += Math.abs(opening);
            tbody.insertAdjacentHTML('beforeend', `
                <tr>
                    <td style="vertical-align:top;">-</td>
                    <td><strong>Opening Balance</strong></td>
                    <td style="vertical-align:top;">-</td>
                    <td style="vertical-align:top;">-</td>
                    <td style="vertical-align:top;">${opening > 0 ? opening.toLocaleString('en-IN', {minimumFractionDigits: 2}) : (opening === 0 ? '0.00' : '')}</td>
                    <td style="vertical-align:top;">${opening < 0 ? Math.abs(opening).toLocaleString('en-IN', {minimumFractionDigits: 2}) : ''}</td>
                    <td style="vertical-align:top;">-</td>
                </tr>
            `);
        }

        if (ledgerTxns.length === 0) {
            tbody.insertAdjacentHTML('beforeend', `<tr><td colspan="8" style="text-align:center; color:var(--text-muted);">No transactions found for this ledger.</td></tr>`);
        } else {
            ledgerCurrentRowOrder = ledgerTxns.map(t => t.id); // full set, for Print Selected — independent of which page is showing

            // Totals must reflect EVERY transaction in this ledger, not
            // just whatever page happens to be showing — computed here in
            // one pass over the full set, before pagination slices it down
            // for display.
            ledgerTxns.forEach(txn => {
                const { debit, credit } = ledgerTxnDebitCredit(txn, id, isAggregate, isAccount);
                totalDebit += debit;
                totalCredit += credit;
            });

            const pageRows = paginateRows('ledgerStatement', ledgerTxns);
            pageRows.forEach(txn => {
                const { debit, credit } = ledgerTxnDebitCredit(txn, id, isAggregate, isAccount);

                // Details Sub-text
                let invDetails;
                if (txn.type === 'Journal') {
                    // Show whichever side of this Journal ISN'T the ledger
                    // currently being viewed — that's the useful counterpart.
                    const viewingIsDebit = txn.journalDebit && ((isAccount && txn.journalDebit.kind === 'account') || (!isAccount && txn.journalDebit.kind === 'party')) && txn.journalDebit.id == id;
                    const other = viewingIsDebit ? txn.journalCredit : txn.journalDebit;
                    const otherLabel = other ? escapeHtml(other.name) : 'Unknown';
                    invDetails = `<div class="text-muted-print" style="font-size:0.75rem; color:var(--text-muted); margin-top:2px;">
                        \u21B3 ${viewingIsDebit ? 'From' : 'To'} ${otherLabel}${txn.narration ? ' - ' + escapeHtml(txn.narration) : ''}
                    </div>`;
                } else if (txn.type === 'Payment' || txn.type === 'Receipt') {
                    const counterpart = isAccount ? (txn.partyName || 'Cash Party') : (txn.accountName || 'Cash');
                    invDetails = `<div class="text-muted-print" style="font-size:0.75rem; color:var(--text-muted); margin-top:2px;">
                        \u21B3 ${escapeHtml(counterpart)}${txn.refInvoiceNo ? ' | Ref: ' + escapeHtml(txn.refInvoiceNo) : ''}${txn.narration ? ' - ' + escapeHtml(txn.narration) : ''}
                    </div>`;
                } else if (isCustomNoPartyType(txn.type)) {
                    const bits = [];
                    if (txn.subLedger) bits.push(escapeHtml(txn.subLedger));
                    bits.push(escapeHtml(txn.accountName || 'Cash'));
                    invDetails = `<div class="text-muted-print" style="font-size:0.75rem; color:var(--text-muted); margin-top:2px;">
                        \u21B3 ${bits.join(' | ')}${txn.narration ? ' - ' + escapeHtml(txn.narration) : ''}
                    </div>`;
                } else {
                    invDetails = (txn.items || []).map(it => 
                        `<div class="text-muted-print" style="font-size:0.75rem; color:var(--text-muted); margin-top:2px;">
                            \u21B3 ${escapeHtml(it.name || 'Item')} : ${it.qty || 0} ${escapeHtml(it.uom || '')} @ \u20B9${(typeof it.inclRate === 'number' ? it.inclRate : 0).toLocaleString('en-IN', {minimumFractionDigits: 2})}
                        </div>`
                    ).join('');
                    if (txn.narration) {
                        invDetails += `<div class="text-muted-print" style="font-size:0.75rem; color:var(--text-muted); margin-top:2px; font-style:italic;">
                            \u21B3 ${escapeHtml(txn.narration)}
                        </div>`;
                    }
                }

                let particularsTitle = 'Sales Account';
                if (txn.type === 'Journal') particularsTitle = 'Journal Entry';
                else if (txn.type === 'Purchase') particularsTitle = 'Purchase Account';
                else if (txn.type === 'RawPurchase') particularsTitle = 'Raw Purchase Account';
                else if (txn.type === 'Payment') particularsTitle = isAccount ? escapeHtml(txn.partyName || 'Cash Party') : 'Payment (Cash/Bank)';
                else if (txn.type === 'Receipt') particularsTitle = isAccount ? escapeHtml(txn.partyName || 'Cash Party') : 'Receipt (Cash/Bank)';
                else if (txn.customVoucherTypeId) particularsTitle = escapeHtml(txn.customVoucherTypeName || 'Custom Voucher');

                // In an aggregate "All Parties" register, lead with who the
                // voucher is against, since that's the whole point of the view.
                if (isAggregate) {
                    const who = txn.partyName || (txn.accountName ? `via ${txn.accountName}` : 'Cash Party');
                    particularsTitle = escapeHtml(who);
                }

                // The "Type" column: a custom voucher type's raw id is an
                // internal slug (e.g. CT_Expense), not something to show —
                // display its actual name instead, same as everywhere else.
                const typeColLabel = txn.customVoucherTypeId ? escapeHtml(txn.customVoucherTypeName || 'Custom') : escapeHtml(txn.type);

                // Payment/Receipt amounts get a distinct color in this
                // statement specifically, since they're the two cash-
                // movement types most worth telling apart at a glance
                // when mixed in with Sales/Purchase/Journal rows.
                const isPaymentTxn = (txn.type === 'Payment');
                const isReceiptTxn = (txn.type === 'Receipt');
                const receiptGreen = '#1B8F53'; // explicit green — --success is blue under the current theme, and this needs to genuinely read as green regardless of theme
                const debitColor = isReceiptTxn ? receiptGreen : (isPaymentTxn ? 'var(--danger)' : 'inherit');
                const creditColor = isPaymentTxn ? 'var(--danger)' : (isReceiptTxn ? receiptGreen : 'inherit');

                tbody.insertAdjacentHTML('beforeend', `
                    <tr style="cursor:pointer;" title="Click to view this voucher">
                        <td class="no-print" data-select-col="ledgerStatement" style="vertical-align:top; display:none;" onclick="event.stopPropagation();">
                            <input type="checkbox" data-select-key="ledgerStatement" data-select-id="${txn.id}" onchange="toggleRowSelection('ledgerStatement', ${txn.id}, this.checked)">
                        </td>
                        <td style="vertical-align:top;" onclick="openTransactionDetail(${txn.id})">${txn.date}</td>
                        <td onclick="openTransactionDetail(${txn.id})">
                            <strong>${particularsTitle}</strong>
                            ${invDetails}
                        </td>
                        <td style="vertical-align:top;" onclick="openTransactionDetail(${txn.id})">${typeColLabel}</td>
                        <td style="vertical-align:top;" onclick="openTransactionDetail(${txn.id})">${txn.invNo}</td>
                        <td style="vertical-align:top; color:${debitColor};" onclick="openTransactionDetail(${txn.id})">${debit > 0 ? debit.toLocaleString('en-IN', {minimumFractionDigits: 2}) : ''}</td>
                        <td style="vertical-align:top; color:${creditColor};" onclick="openTransactionDetail(${txn.id})">${credit > 0 ? credit.toLocaleString('en-IN', {minimumFractionDigits: 2}) : ''}</td>
                        <td class="no-print" style="vertical-align:top; white-space:nowrap;">
                            <button onclick="event.stopPropagation(); deleteVoucherSmart(${txn.id})" class="btn-danger" style="padding:2px 8px; font-size:0.68rem; width:auto;">Delete</button>
                        </td>
                    </tr>
                `);
            });
        }

        // Closing Balance Logic
        let netBalance = totalDebit - totalCredit;
        let balanceText = '';
        let balanceColor = '';

        if (isAggregate) {
            balanceText = `Total: \u20B9${(totalDebit + totalCredit).toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
            balanceColor = 'var(--accent)';
        } else if (netBalance > 0) {
            balanceText = `By Closing Balance (Dr): \u20B9${netBalance.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
            balanceColor = 'var(--accent)';
        } else if (netBalance < 0) {
            balanceText = `To Closing Balance (Cr): \u20B9${Math.abs(netBalance).toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
            balanceColor = 'var(--danger)';
        } else {
            balanceText = `Settled (\u20B90.00)`;
            balanceColor = 'var(--success)';
        }

        // Totals are shown in the summary cards above the table and in the
        // print header, so the footer stays empty rather than repeating them.
        tfoot.innerHTML = '';

        // Print header totals (these are what appear on a saved PDF).
        const hdrTotals = document.getElementById('ledgerHeaderTotals');
        if (hdrTotals) {
            hdrTotals.style.display = 'flex';
            document.getElementById('ledgerHdrDebit').innerText =
                '\u20B9' + totalDebit.toLocaleString('en-IN', {minimumFractionDigits: 2});
            document.getElementById('ledgerHdrCredit').innerText =
                '\u20B9' + totalCredit.toLocaleString('en-IN', {minimumFractionDigits: 2});
            const hdrBal = document.getElementById('ledgerHdrBalance');
            hdrBal.innerText = balanceText;
            hdrBal.style.color = balanceColor;
        }

        // Mirror the footer totals into the summary bar at the top of the
        // panel, so a long ledger doesn't have to be scrolled to the bottom
        // just to read the closing balance.
        const topSummary = document.getElementById('ledgerTopSummary');
        if (topSummary) {
            topSummary.style.display = 'flex';
            document.getElementById('ledgerTopDebit').innerText =
                '\u20B9' + totalDebit.toLocaleString('en-IN', {minimumFractionDigits: 2});
            document.getElementById('ledgerTopCredit').innerText =
                '\u20B9' + totalCredit.toLocaleString('en-IN', {minimumFractionDigits: 2});
            // balanceText already carries its own "By/To Closing Balance"
            // wording plus the figure; split it so the label sits above the
            // number like the two cards beside it.
            const sep = balanceText.indexOf(': ');
            const lbl = document.getElementById('ledgerTopBalanceLabel');
            const val = document.getElementById('ledgerTopBalance');
            if (sep > -1) {
                lbl.innerText = balanceText.slice(0, sep);
                val.innerText = balanceText.slice(sep + 2);
            } else {
                lbl.innerText = isAggregate ? 'Total' : 'Closing Balance';
                val.innerText = balanceText.replace(/^Total: /, '');
            }
            // With the opening balance excluded, this figure is the period's
            // net movement rather than what's actually owed — say so, since
            // a printed statement can't be asked what mode produced it.
            if (!includeOpening) {
                lbl.innerText = 'Net Movement in Period';
            }
            val.style.color = balanceColor;
        }

        renderPaginationControls('ledgerStatement', ledgerTxns.length, () => openLedgerStatement(kind, id));

        document.getElementById('ledgerPrintArea').style.display = 'block';
        if (!document.getElementById('panelLedger').classList.contains('active')) {
            openPanel('panelLedger');
        }
    }

    // Quick-add: jumps to Post Voucher with this ledger's party or account
    // already filled in, so adding an entry while looking at a ledger
    // doesn't mean leaving it and searching for the same party again.
    function addVoucherFromLedger() {
        if (!lastLedger || (lastLedger.kind !== 'party' && lastLedger.kind !== 'account')) return;
        const { kind, id } = lastLedger;
        openPanel('panelVoucher');
        if (kind === 'party') {
            const party = parties.find(p => p.id == id);
            if (!party) return;
            document.getElementById('vType').value = 'Sales';
            toggleVoucherMode();
            document.getElementById('vPartySearch').value = party.name;
            document.getElementById('vParty').value = party.id;
            const clearBtn = document.getElementById('vPartyClearBtn');
            if (clearBtn) clearBtn.style.display = 'block';
            warnIfPartyOwes(party.id);
        } else {
            const acc = accounts.find(a => a.id == id);
            if (!acc) return;
            // Receipt (money in) is the far more common reason to jump
            // straight to an account from its ledger; Payment is one tap
            // away via the Voucher Type dropdown if that's what's needed.
            document.getElementById('vType').value = 'Receipt';
            toggleVoucherMode();
            document.getElementById('vAccount').value = acc.id;
        }
    }

    // ---- Generic action-menu dropdown (used by the ledger "Actions" button) ----
    function toggleActionMenu(id) {
        const list = document.getElementById(id);
        if (!list) return;
        const wasOpen = list.classList.contains('open');
        closeActionMenus();
        if (!wasOpen) list.classList.add('open');
    }
    function closeActionMenus() {
        document.querySelectorAll('.action-menu-list.open').forEach(el => el.classList.remove('open'));
    }
    // Close any open action menu when tapping/clicking outside it.
    document.addEventListener('click', function(e) {
        if (e.target.closest('.action-menu-wrap')) return;
        closeActionMenus();
    });

    // Opens the underlying voucher for a ledger-statement row: the Tax
    // Invoice view for Sales/Purchase, or the Payment/Receipt voucher view
    // for cash entries (both reuse the same printable modal).
    function openTransactionDetail(txnId) {
        printInvoice(txnId);
    }

    // ---- Generic "save to file" helpers ----

    // Print any region (panel/statement) on its own page -> browser's
    // print dialog lets the user save it as PDF.
    // ---- Smart print: PDF + Share Sheet fallback for iOS home-screen apps ----
    // window.print() is silently disabled by iOS WebKit when the app is
    // running "standalone" (opened via an Add to Home Screen icon, no
    // Safari chrome). Detect that case and render the printable node to
    // a PDF instead, then hand it to the native Share Sheet — from there
    // the person can Save to Files, AirPrint, or send it anywhere.
    // Everywhere else (desktop, or the page opened as a normal Safari/
    // Chrome tab) keeps using window.print() exactly as before.
    // Printing and PDF export are restricted to computers and tablets.
    // Mobile Safari's canvas limits, memory ceiling and popup rules made
    // phone exports unreliable in ways that couldn't be worked around
    // safely \u2014 the workarounds themselves risked the browser killing the
    // app mid-export. Everything else in the app works exactly the same on
    // a phone; only Save as PDF / Print is held back, with a clear message
    // rather than a silent failure.
    //
    // Phones are identified by physical screen size rather than user-agent
    // string: an iPad reports itself as a Mac on modern iOS, and Android
    // UA strings are notoriously unreliable, but a screen whose smaller
    // side is under 600 CSS px is a phone in practice.
    function isPhoneDevice() {
        const w = window.screen && window.screen.width ? window.screen.width : window.innerWidth;
        const h = window.screen && window.screen.height ? window.screen.height : window.innerHeight;
        const shortSide = Math.min(w || 0, h || 0);
        const uaPhone = /iPhone|iPod/i.test(navigator.userAgent)
                     || (/Android/i.test(navigator.userAgent) && /Mobile/i.test(navigator.userAgent));
        return uaPhone || (shortSide > 0 && shortSide < 600);
    }

    // Single gate every print/export entry point checks first.
    // Applied once at startup so the CSS can hide print controls.
    try {
        if (isPhoneDevice()) document.documentElement.classList.add('is-phone');
    } catch (e) { /* detection is best-effort; the JS gate still applies */ }

    // Phones are allowed again. The restriction existed because the old
    // screenshot-based export hit Safari's canvas limits and could exhaust
    // memory badly enough for iOS to kill the app. PDFs are now written
    // directly as text, which has none of those costs, so the gate is only
    // kept for the legacy image path (the invoice's on-screen Print button)
    // until that is migrated too.
    function canPrintHere() { return true; }

    function isStandaloneApp() {
        return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
            || window.navigator.standalone === true;
    }

    async function smartPrint(node, filenameBase, fallbackPrintFn) {
        // The custom PDF path now runs in a normal browser tab too, not just
        // the installed app. It was originally gated to standalone-only as a
        // safety net in case the two CDN libraries weren't available \u2014 but
        // that meant a browser tab always fell back to the raw browser print
        // dialog and lost every layout fix (A4 sizing, centring, full-width
        // capture, all-rows pagination). The library check below is the part
        // that actually matters, so it's kept; the standalone requirement is
        // not.
        if (typeof html2canvas === 'undefined' || typeof window.jspdf === 'undefined') {
            fallbackPrintFn();
            return;
        }
        // The PDF is generated FIRST, and only then delivered. Claiming the
        // new tab up-front (to dodge the popup blocker) backfired badly on
        // iOS: opening a tab immediately moves this page to the background,
        // and html2canvas captures a backgrounded page as blank \u2014 which
        // produced a correctly-sized but completely empty PDF. Capturing
        // while the page is still frontmost is non-negotiable; the delivery
        // problem is handled afterwards instead (see the end of the try
        // block), where a blocked popup simply becomes a download.
        const wantsTab = !isStandaloneApp();
        // .no-print elements (action buttons, the e-Way Bill/paper-size
        // toolbar, etc.) are only hidden via an `@media print` rule,
        // which never applies to a live on-screen html2canvas capture.
        // Actually hide them for real just for the snapshot, then restore
        // exactly what was there before.
        const noPrintEls = node.querySelectorAll('.no-print');
        const prevDisplay = Array.from(noPrintEls).map(el => el.style.display);
        noPrintEls.forEach(el => { el.style.display = 'none'; });

        // Swap in crisp print colors (see .pdf-capture-mode) and lift any
        // overflow-x:auto clipping (e.g. the ledger's scrollable table),
        // so the snapshot captures the FULL width of wide content instead
        // of only whatever fit in the on-screen scroll viewport.
        const prevOverflow = node.style.overflow;
        const prevScale = clearInvoiceScale();
        // Print/PDF must always be the full paper invoice, never the compact
        // screen card view.
        const wasScreenView = node.classList.contains('screen-view');
        node.classList.remove('screen-view');
        node.classList.add('pdf-capture-mode');
        node.style.overflow = 'visible';
        // Lay the document out at a proper page width for the capture,
        // rather than whatever narrow width it happens to occupy on a
        // phone screen. Capturing at ~390px forced every table column to
        // squeeze, which is what made printed text look cramped and
        // congested inside its boxes \u2014 the PDF then just scaled that
        // already-squashed layout up to A4. A4's usable width is ~194mm
        // \u2248 750px at 96dpi, so this lays out the way a desktop browser
        // would before printing. Restored immediately after capture.
        const prevCaptureWidth = node.style.width;
        const prevCaptureMaxWidth = node.style.maxWidth;
        const prevCaptureShrink = node.style.flexShrink;
        // 780px is a MINIMUM, not a hard cap. pdf-capture-mode is already
        // applied above, which is what unclips a wide report table to its
        // true content width (see the .table-responsive rule) \u2014 reading
        // scrollWidth now, before forcing any width, captures that true
        // size. Forcing every document down to exactly 780px regardless
        // was fine for the invoice (which never needed more) but silently
        // cropped a wider report's table: content past 780px was still
        // visually spilling out on screen thanks to overflow:visible, but
        // html2canvas was only ever told to capture 780px, so those extra
        // columns just never made it into the PDF at all.
        // max-width cleared FIRST — measuring scrollWidth before this
        // would risk reading a value still constrained by whatever
        // max-width the node already had, undercounting the true content
        // width this is meant to capture.
        node.style.maxWidth = 'none';
        node.style.width = '';
        const naturalWidth = node.scrollWidth;
        node.style.width = Math.max(780, naturalWidth) + 'px';
        // .invoice-box is a flex child of #invoiceModal, and flex items
        // shrink to fit their container by default EVEN WITH an explicit
        // width set \u2014 without this, the 780px above was being squeezed
        // straight back down to whatever the phone's own screen width was,
        // which is exactly the layout that was congesting the text.
        node.style.flexShrink = '0';

        try {
            // The logo (and any other <img>) is now a real file rather than
            // an inline data URI, so it isn't guaranteed to be decoded at
            // the instant we snapshot — html2canvas draws whatever is ready
            // and would silently leave a blank space where the logo should
            // be on the PDF. Wait for every image in the node to finish
            // first. Failures resolve rather than reject, so one broken
            // image can't block the whole export.
            await Promise.all(
                Array.from(node.querySelectorAll('img')).map(img => {
                    if (img.complete && img.naturalWidth > 0) return Promise.resolve();
                    return new Promise(resolve => {
                        img.addEventListener('load', resolve, { once: true });
                        img.addEventListener('error', resolve, { once: true });
                    });
                })
            );

            // Explicit width/height (and matching windowWidth/windowHeight)
            // tell html2canvas to render the node's FULL scrollable content,
            // not just whatever fits in one screen's height — without this,
            // long content (e.g. a ledger with many rows) gets cut off after
            // one viewport's worth.
            // iOS Safari silently truncates any canvas beyond roughly 16.7
            // MILLION pixels of total area (and ~8192px on a side). It does
            // not throw \u2014 it just quietly returns a canvas whose lower
            // portion is blank, which is exactly why a full month's report
            // stopped partway down the page with empty space below it. So
            // the scale is derived from an area budget rather than picked
            // as a flat number: sharp (3x) for short documents like a single
            // invoice, automatically stepping down for a long report so the
            // whole thing survives the capture. Better slightly softer text
            // than a report missing half its rows.
            // Single, straightforward capture. An earlier version split
            // this into repeated chunked captures to work around Safari's
            // canvas height limit, but calling the capture library many
            // times over re-processes the whole page each time and could
            // exhaust memory on a phone badly enough for iOS to kill the
            // app. Printing is now restricted to computers and tablets
            // (see canPrintHere below), which have no such constraint, so
            // the simple approach is both sufficient and far safer.
            const canvas = await html2canvas(node, {
                scale: 2,
                backgroundColor: '#ffffff',
                useCORS: true,
                width: node.scrollWidth,
                height: node.scrollHeight,
                windowWidth: node.scrollWidth,
                windowHeight: node.scrollHeight
            });

            // Guard against a blank capture. html2canvas can hand back a
            // correctly-sized but entirely empty canvas (a backgrounded tab
            // on iOS being the classic cause), which previously sailed
            // through and produced a blank-but-perfectly-formatted PDF.
            // Sampling a small grid is enough to tell "real content" from
            // "uniformly one colour", and costs nothing next to the capture
            // itself. If it IS blank, fall back to the browser's own print
            // rather than handing over an empty file.
            let looksBlank = true;
            try {
                // Scan EVERY chunk, on a fine grid, and stop the moment any
                // variation is found. Sampling only the first chunk on a
                // coarse grid risked declaring a real report blank just
                // because its top strip happened to be sparse — a false
                // positive here throws away a perfectly good export.
                const probe = canvas.getContext('2d');
                const step = Math.max(1, Math.floor(Math.min(canvas.width, canvas.height) / 60));
                let first = null;
                outer:
                for (let y = 0; y < canvas.height; y += step) {
                    for (let x = 0; x < canvas.width; x += step) {
                        const d = probe.getImageData(x, y, 1, 1).data;
                        const key = d[0] + ',' + d[1] + ',' + d[2] + ',' + d[3];
                        if (first === null) { first = key; continue; }
                        if (key !== first) { looksBlank = false; break outer; }
                    }
                }
            } catch (e) {
                // Couldn't sample (tainted canvas etc.) — assume it's fine
                // rather than blocking a legitimate export.
                looksBlank = false;
            }
            if (looksBlank) {
                console.warn('Capture came back blank — using the browser print dialog instead.');
                fallbackPrintFn();
                return;
            }

            const { jsPDF } = window.jspdf;

            // Slice the (possibly very tall) captured image across as many
            // A4 pages as it takes, instead of one giant single-page PDF —
            // same "print a long report" pattern people expect from a real
            // printer, and it prints/paginates properly if opened on paper.
            // Portrait was previously hardcoded, which squeezed every wide,
            // many-column table (Ledger Statement, GST report) into a
            // narrow ~194mm page no matter how the content was actually
            // shaped \u2014 seven columns of real numbers got tiny. Pages orient
            // to whatever the captured content's own proportions call for:
            // content genuinely wider than it is tall gets the extra ~90mm
            // of width landscape provides; a naturally tall document (the
            // invoice, a long single-column list) stays portrait exactly as
            // it always has, so nothing changes there.
            const isLandscape = canvas.width > canvas.height;
            const a4WidthMm = isLandscape ? 297 : 210;
            const a4HeightMm = isLandscape ? 210 : 297;
            const marginMm = 8;
            const usableWidthMm = a4WidthMm - marginMm * 2;
            // A few mm of breathing room at the foot of each page. The
            // slice boundary is a blind pixel cut \u2014 it has no idea whether
            // it's landing in whitespace or straight through the Authorized
            // Signatory line, which is exactly what was clipping it. Ending
            // each page slightly short means a cut never lands flush
            // against the very bottom of the content.
            const bottomGutterMm = 6;
            const usableHeightMm = a4HeightMm - marginMm * 2 - bottomGutterMm;

            const imgWidthMm = usableWidthMm;
            const imgHeightMm = (canvas.height * imgWidthMm) / canvas.width;
            const pxPerMm = canvas.width / imgWidthMm;
            const pageHeightPx = usableHeightMm * pxPerMm;

            const pdf = new jsPDF({ orientation: isLandscape ? 'landscape' : 'portrait', unit: 'mm', format: 'a4' });
            let renderedPx = 0;
            let pageNum = 0;
            // Most reports (a short GST statement, a small ledger) fit
            // entirely on one page \u2014 pinning that single page's content
            // to the top-left left a large dead strip of blank paper below
            // it, which read as lopsided rather than centred. When the
            // whole document fits on one page, it's centred both ways
            // instead; a document that genuinely spans several pages keeps
            // each page filled edge-to-edge as before, since centring only
            // makes sense once there's spare room to centre within.
            const fitsOnOnePage = canvas.height <= pageHeightPx;
            // For centring specifically, use the page's TRUE usable height
            // (no bottom gutter) \u2014 the gutter exists to stop a blind
            // slice-cut from landing mid-content across multiple pages,
            // which isn't a concern once the whole document fits on one
            // page with room to spare; using the gutter-reduced height here
            // just made the centring lopsided by that same 6mm.
            const centerHeightMm = a4HeightMm - marginMm * 2;

            // Where every row STARTS, in canvas pixels. The slice loop cuts
            // at a blind pixel offset, so a page boundary landing mid-row
            // sliced rows in half \u2014 the bottom of one page showing the top
            // of a row and the next page showing its remainder. Knowing the
            // real row boundaries lets each page end just BEFORE a row
            // instead of through it. Covers report tables, ledger rows and
            // the invoice-card lists alike.
            const nodeTop = node.getBoundingClientRect().top;
            const rowStarts = [];
            node.querySelectorAll('tbody tr, .inv-card').forEach(el => {
                const top = (el.getBoundingClientRect().top - nodeTop) * 2;
                if (top > 0) rowStarts.push(top);
            });
            rowStarts.sort((a, b) => a - b);

            // Largest row boundary at or before `limit` — but only if it
            // still makes real progress down the page, since a row taller
            // than a whole page has to be cut regardless.
            const snapToRow = (from, limit) => {
                let best = null;
                for (let i = 0; i < rowStarts.length; i++) {
                    const bnd = rowStarts[i];
                    if (bnd <= from) continue;
                    if (bnd > limit) break;
                    best = bnd;
                }
                if (best !== null && (best - from) > pageHeightPx * 0.55) return best;
                return limit;
            };

            while (renderedPx < canvas.height) {
                let sliceEnd = Math.min(renderedPx + pageHeightPx, canvas.height);
                // Only snap while there's more content to come; the last
                // page has nothing after it to split.
                if (sliceEnd < canvas.height) sliceEnd = snapToRow(renderedPx, sliceEnd);
                const sliceHeightPx = sliceEnd - renderedPx;

                const sliceCanvas = document.createElement('canvas');
                sliceCanvas.width = canvas.width;
                sliceCanvas.height = sliceHeightPx;
                const sctx = sliceCanvas.getContext('2d');
                sctx.fillStyle = '#ffffff';
                sctx.fillRect(0, 0, sliceCanvas.width, sliceCanvas.height);
                sctx.drawImage(
                    canvas, 0, renderedPx, canvas.width, sliceHeightPx,
                    0, 0, canvas.width, sliceHeightPx
                );
                const sliceData = sliceCanvas.toDataURL('image/png');
                const sliceHeightMm = (sliceHeightPx * imgWidthMm) / canvas.width;

                let xMm = marginMm, yMm = marginMm, wMm = imgWidthMm;
                if (fitsOnOnePage) {
                    // Re-fit to whichever dimension is the tighter constraint,
                    // then centre in both directions \u2014 a short, narrow
                    // report shouldn't be stretched edge-to-edge just because
                    // that's the default for a full page of content.
                    const byWidth = imgWidthMm;
                    const byWidthHeight = sliceHeightMm;
                    const byHeight = centerHeightMm;
                    const byHeightWidth = (canvas.width * byHeight) / canvas.height;
                    if (byHeightWidth <= usableWidthMm) {
                        wMm = byHeightWidth;
                        xMm = marginMm + (usableWidthMm - wMm) / 2;
                        yMm = marginMm;
                    } else {
                        wMm = byWidth;
                        xMm = marginMm;
                        yMm = marginMm + (centerHeightMm - byWidthHeight) / 2;
                    }
                }
                const finalHeightMm = fitsOnOnePage ? (sliceHeightMm * wMm / imgWidthMm) : sliceHeightMm;

                if (pageNum > 0) pdf.addPage();
                pdf.addImage(sliceData, 'PNG', xMm, yMm, wMm, finalHeightMm);

                renderedPx += sliceHeightPx;
                pageNum++;
            }

            const blob = pdf.output('blob');
            const safeName = (filenameBase || 'Document').replace(/[^\w.-]+/g, '_');
            const file = new File([blob], `${safeName}.pdf`, { type: 'application/pdf' });

            // Browser tab: hand the finished PDF to the browser's own PDF
            // viewer, which already knows how to print and save it. The tab
            // is opened only now, once capture is safely done.
            if (wantsTab) {
                const burl = URL.createObjectURL(blob);
                let opened = null;
                try { opened = window.open(burl, '_blank'); } catch (e) { opened = null; }
                if (!opened) {
                    // Popup blocked (common once the tap is no longer
                    // "recent" enough for the browser) \u2014 download instead of
                    // silently doing nothing.
                    const da = document.createElement('a');
                    da.href = burl;
                    da.download = `${safeName}.pdf`;
                    document.body.appendChild(da);
                    da.click();
                    document.body.removeChild(da);
                }
                setTimeout(() => URL.revokeObjectURL(burl), 60000);
                return;
            }

            if (navigator.canShare && navigator.canShare({ files: [file] })) {
                try {
                    await navigator.share({ files: [file], title: safeName });
                    return;
                } catch (err) {
                    if (err && err.name === 'AbortError') return; // person cancelled the share sheet
                }
            }
            // Share Sheet unavailable — fall back to a direct download.
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `${safeName}.pdf`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(() => URL.revokeObjectURL(url), 4000);
        } catch (err) {
            console.error('PDF export failed, falling back to print dialog', err);
            fallbackPrintFn();
        } finally {
            noPrintEls.forEach((el, i) => { el.style.display = prevDisplay[i]; });
            node.classList.remove('pdf-capture-mode');
            node.style.width = prevCaptureWidth;
            node.style.maxWidth = prevCaptureMaxWidth;
            node.style.flexShrink = prevCaptureShrink;
            if (wasScreenView) node.classList.add('screen-view');
            restoreInvoiceScale(prevScale);
            node.style.overflow = prevOverflow;
        }
    }

    // Reports with on-screen pagination (Stock Summary, Payments/Receipts,
    // Sales Statement, Purchase Report, Ledger) only ever have the CURRENT
    // page's rows in the DOM \u2014 "Save as PDF" was capturing exactly that,
    // silently leaving out everything past the first page. This expands to
    // show every row matching whatever period/filter is selected, waits
    // for the actual capture to fully finish, then restores the normal
    // paginated view \u2014 the on-screen list is never permanently changed,
    // only during the moment of export.
    // Reads the report table that's already on screen and writes it as a
    // real PDF. This replaces the old screenshot-to-bitmap route, so there's
    // no canvas height limit (long reports no longer get truncated), no
    // blank-capture problem, and the text stays selectable and sharp.
    function extractTableForPdf(rootEl) {
        const table = rootEl.matches && rootEl.matches('table')
            ? rootEl : rootEl.querySelector('table');
        if (!table) return null;

        const visible = el => {
            if (!el) return false;
            if (el.classList && el.classList.contains('no-print')) return false;
            return el.offsetParent !== null || el.getClientRects().length > 0;
        };

        // Header: take the LAST header row, since grouped headers (the GST
        // tax summary, for instance) put the real column labels there.
        const headRows = [...table.querySelectorAll('thead tr')].filter(visible);
        const headRow = headRows.length ? headRows[headRows.length - 1] : null;
        if (!headRow) return null;
        // Columns that only make sense on screen — Action buttons, tick
        // boxes — are dropped entirely rather than printed as blank space
        // that pushes the real columns out of alignment.
        const SCREEN_ONLY = /^(action|actions|select|delete|edit|print)$/i;
        // A header cell hidden with display:none (Stock Summary's optional
        // "Sold in Period" column) still exists in the DOM, but its matching
        // body cells do not. Including it shifted every value one column to
        // the left, so hidden headers are skipped along with screen-only ones.
        const headCells = [...headRow.children].filter(th => {
            if (th.classList.contains('no-print')) return false;
            const s = getComputedStyle(th);
            return s.display !== 'none' && s.visibility !== 'hidden';
        });
        const keep = [];
        const heads = [];
        headCells.forEach((th, i) => {
            const label = th.innerText.replace(/\s+/g, ' ').trim();
            if (SCREEN_ONLY.test(label)) return;
            keep.push(i);
            heads.push(label);
        });

        const pick = (tr, joiner) => {
            const cells = [...tr.children].filter(td => {
                if (td.classList.contains('no-print')) return false;
                const s = getComputedStyle(td);
                return s.display !== 'none' && s.visibility !== 'hidden';
            });
            return keep.map(i => {
                const td = cells[i];
                if (!td) return '';
                return td.innerText.replace(/\s*\n\s*/g, joiner).replace(/[ \t]+/g, ' ').trim();
            });
        };
        // Item detail lines stay on their own lines rather than being run
        // together — the GST register's per-item breakdown was becoming one
        // very long string that overlapped the next column.
        const bodyRows = [...table.querySelectorAll('tbody tr')].filter(visible).map(tr => pick(tr, '\n'));
        const footRows = [...table.querySelectorAll('tfoot tr')].filter(visible).map(tr => pick(tr, ' '));

        return { heads, bodyRows, footRows, keep };
    }

    // Column widths from the rendered table, so the PDF keeps roughly the
    // proportions already tuned on screen instead of dividing evenly.
    function columnWidthsFrom(rootEl, count) {
        const table = rootEl.matches && rootEl.matches('table') ? rootEl : rootEl.querySelector('table');
        const headRows = table ? [...table.querySelectorAll('thead tr')] : [];
        const headRow = headRows.length ? headRows[headRows.length - 1] : null;
        if (!headRow) return new Array(count).fill(1);
        const cells = [...headRow.children].filter(th => {
            if (th.classList.contains('no-print')) return false;
            const s = getComputedStyle(th);
            return s.display !== 'none' && s.visibility !== 'hidden';
        });
        const SCREEN_ONLY = /^(action|actions|select|delete|edit|print)$/i;
        const widths = [];
        cells.forEach(th => {
            const label = th.innerText.replace(/\s+/g, ' ').trim();
            if (SCREEN_ONLY.test(label)) return;
            widths.push(Math.max(1, th.getBoundingClientRect().width));
        });
        const total = widths.reduce((s, w) => s + w, 0) || 1;
        return widths.map(w => (w / total) * count);
    }

    async function printTablePdf(elementId, title, opts) {
        opts = opts || {};
        if (!isAdmin() && !hasPermission('exportPrint')) {
            return alert("Only an admin, or a user with 'Export / print' turned on, can print or export.");
        }
        const el = document.getElementById(elementId);
        if (!el) return;
        const data = extractTableForPdf(el);
        if (!data || !data.heads.length) {
            // Nothing table-shaped to export — fall back rather than produce
            // an empty file.
            return alert('Nothing to export on this screen.');
        }
        const rel = columnWidthsFrom(el, data.heads.length);
        // Right-align columns that hold money or plain numbers, matching how
        // they read on screen.
        const numericCol = i => data.bodyRows.length > 0 && data.bodyRows
            .filter(r => r[i] != null && r[i] !== '' && r[i] !== '\u2014')
            .every(r => /^[\u20B9\s\-()0-9.,%]+$/.test(String(r[i]).replace(/\n/g, ' ')));

        const columns = data.heads.map((h, i) => ({
            label: h,
            width: rel[i] || 1,
            align: numericCol(i) ? 'right' : 'left',
            wrap: !numericCol(i),
            get: r => (r[i] == null ? '' : r[i])
        }));

        // Rows the caller wants appended — used for the ledger, whose
        // Debit/Credit/Closing figures live in on-screen tiles outside the
        // printed table, so the PDF had no totals at all and everything had
        // to be added up by hand.
        if (opts.appendRows && opts.appendRows.length) {
            opts.appendRows.forEach(r => data.bodyRows.push(r));
        }

        const totals = [];
        if (data.footRows.length) {
            const f = data.footRows[data.footRows.length - 1];
            f.forEach((v, i) => { if (v) totals.push({ colIndex: i, text: v, align: columns[i] && columns[i].align }); });
        }

        const periodEl = el.querySelector('[id$="PeriodLabel"]');
        const bytes = SarvaDocs.buildTablePDF({
            title: title,
            subtitle: 'Sarvadharani Seeds' + (periodEl ? ' \u00b7 ' + periodEl.innerText.trim() : ''),
            columns: columns,
            rows: data.bodyRows,
            totals: totals,
            emptyText: 'No entries for this selection.'
        });
        const name = String(title || 'Report').replace(/[^\w.-]+/g, '_') + '.pdf';
        if (SarvaPDF.supportsShare()) await SarvaPDF.share(bytes, name, title);
        else SarvaPDF.open(bytes);
    }

    async function printAllRows(elementId, title, listKey, rerenderFn) {
        const state = pageStateFor(listKey);
        const savedPage = state.page, savedSize = state.pageSize;
        state.page = 1;
        state.pageSize = 999999;
        rerenderFn();
        try {
            await printTablePdf(elementId, title);
        } finally {
            state.page = savedPage;
            state.pageSize = savedSize;
            rerenderFn();
        }
    }

    // Every remaining report button still called this screenshot-based
    // function — Payments & Receipts, Trial Balance, Delivery Notes,
    // Processed, Raw Purchase, Voucher Entries and the Gap Check. Rather
    // than rewire each button, printRegion now routes to the same direct
    // PDF writer the other reports use, so they all behave alike and none
    // is left on the old image path.
    function printRegion(elementId, title) {
        return printTablePdf(elementId, String(title || 'Report').replace(/&amp;/g, '&'));
    }

    function csvCell(v) {
        const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
        return '"' + s.replace(/"/g, '""') + '"';
    }

    function downloadCSV(filename, rows) {
        const csv = rows.map(r => r.map(csvCell).join(',')).join('\r\n');
        // BOM so Excel reads the rupee sign and unicode correctly
        const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename.endsWith('.csv') ? filename : filename + '.csv';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 500);
    }

    // ---- Export / Import all data (JSON backup, move to another device) ----
    // This does NOT touch Firebase/cloud sync directly — it just downloads a
    // JSON snapshot of everything, and on import merges records into the
    // same in-memory arrays + localStorage keys the rest of the app already
    // uses, then calls syncCloud() exactly like every other change does.
    function exportAllData() {
        const payload = {
            exportedAt: new Date().toISOString(),
            appName: 'Sarvadharani seeds',
            version: 1,
            parties, stockItems, transactions, accounts,
            stockGroups, ledgerGroups, refCounter, subLedgers, customVoucherTypes
        };
        const json = JSON.stringify(payload, null, 2);
        const blob = new Blob([json], { type: 'application/json;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        const stamp = new Date().toISOString().slice(0, 10);
        a.href = url;
        a.download = `sarvadharani-seeds-backup-${stamp}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 500);
    }

    function handleImportFile(event) {
        const file = event.target.files && event.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
            let data;
            try {
                data = JSON.parse(reader.result);
            } catch (err) {
                document.getElementById('importSummary').innerHTML =
                    '<span style="color:var(--danger);">This doesn\'t look like a valid export file (couldn\'t parse JSON).</span>';
                return;
            }
            mergeImportedData(data);
            event.target.value = ''; // allow re-choosing the same file later
        };
        reader.onerror = () => {
            document.getElementById('importSummary').innerHTML =
                '<span style="color:var(--danger);">Could not read that file.</span>';
        };
        reader.readAsText(file);
    }

    // Merge one array of imported records into the matching local array,
    // matched by "id" so records already present (same id) are left alone —
    // nothing already on this device gets deleted or overwritten.
    function mergeById(localArr, importedArr) {
        if (!Array.isArray(importedArr)) return { arr: localArr, added: 0 };
        const existingIds = new Set(localArr.map(x => x.id));
        let added = 0;
        importedArr.forEach(rec => {
            if (rec && rec.id != null && !existingIds.has(rec.id)) {
                localArr.push(rec);
                existingIds.add(rec.id);
                added++;
            }
        });
        return { arr: localArr, added };
    }

    // Sub-ledger categories are plain strings, not objects with an id —
    // merge by exact (case-insensitive) name instead.
    function mergeStrings(localArr, importedArr) {
        if (!Array.isArray(importedArr)) return { arr: localArr, added: 0 };
        const existingLower = new Set(localArr.map(s => String(s).toLowerCase()));
        let added = 0;
        importedArr.forEach(name => {
            if (name && !existingLower.has(String(name).toLowerCase())) {
                localArr.push(name);
                existingLower.add(String(name).toLowerCase());
                added++;
            }
        });
        return { arr: localArr, added };
    }

    function mergeImportedData(data) {
        if (!data || typeof data !== 'object') {
            document.getElementById('importSummary').innerHTML =
                '<span style="color:var(--danger);">That file does not contain recognizable backup data.</span>';
            return;
        }

        const r1 = mergeById(parties, data.parties);
        const r2 = mergeById(stockItems, data.stockItems);
        const r3 = mergeById(transactions, data.transactions);
        const r4 = mergeById(accounts, data.accounts);
        const r5 = mergeById(stockGroups, data.stockGroups);
        const r6 = mergeById(ledgerGroups, data.ledgerGroups);
        const r7 = mergeStrings(subLedgers, data.subLedgers);
        const r8 = mergeById(customVoucherTypes, data.customVoucherTypes);

        // refCounter is a small object of counters, not a list — keep
        // whichever count is higher for each so voucher numbering never
        // goes backwards or collides after the merge.
        if (data.refCounter && typeof data.refCounter === 'object') {
            Object.keys(data.refCounter).forEach(k => {
                const incoming = Number(data.refCounter[k]) || 0;
                const current = Number(refCounter[k]) || 0;
                refCounter[k] = Math.max(current, incoming);
            });
        }

        localStorage.setItem('tally_mob_parties', JSON.stringify(parties));
        localStorage.setItem('tally_mob_stock', JSON.stringify(stockItems));
        localStorage.setItem('tally_mob_db', JSON.stringify(transactions));
        localStorage.setItem('tally_mob_accounts', JSON.stringify(accounts));
        localStorage.setItem('tally_mob_stockgroups', JSON.stringify(stockGroups));
        localStorage.setItem('tally_mob_ledgergroups', JSON.stringify(ledgerGroups));
        localStorage.setItem('tally_mob_refcounter', JSON.stringify(refCounter));
        localStorage.setItem('tally_mob_subledgers', JSON.stringify(subLedgers));
        localStorage.setItem('tally_mob_vouchertypes', JSON.stringify(customVoucherTypes));
        syncCloud();

        render();

        const totalAdded = r1.added + r2.added + r3.added + r4.added + r5.added + r6.added + r7.added + r8.added;
        document.getElementById('importSummary').innerHTML = `
            <div style="background: rgba(52,211,153,0.1); border:1px solid rgba(52,211,153,0.3); color:var(--success); padding:10px 14px; border-radius:12px;">
                Import complete &mdash; ${totalAdded} new record(s) merged in.<br>
                <span style="font-size:0.78rem; color:var(--text-muted);">
                    Parties +${r1.added} &middot; Items +${r2.added} &middot; Vouchers +${r3.added} &middot; Accounts +${r4.added} &middot;
                    Stock Groups +${r5.added} &middot; Ledger Groups +${r6.added} &middot; Categories +${r7.added} &middot; Voucher Types +${r8.added}
                </span>
            </div>
        `;
    }

    // Export the table that owns the given tbody, skipping any buttons.
    function exportTableCSV(tbodyId, filename) {
        if (!isAdmin() && !hasPermission('exportPrint')) { alert("Only an admin, or a user with 'Export / print' turned on, can print or export."); return; }
        const tbody = document.getElementById(tbodyId);
        if (!tbody) return;
        const table = tbody.closest('table');
        if (!table) return;
        const rows = [];
        table.querySelectorAll('tr').forEach(tr => {
            const cells = [];
            tr.querySelectorAll('th, td').forEach(cell => {
                const clone = cell.cloneNode(true);
                clone.querySelectorAll('button').forEach(b => b.remove());
                cells.push(clone.innerText);
            });
            if (cells.some(c => c && c.trim() !== '')) rows.push(cells);
        });
        if (rows.length === 0) return alert("Nothing to export.");
        downloadCSV(filename, rows);
    }

    function exportLedgerCSV() {
        if (!isAdmin() && !hasPermission('exportPrint')) return alert("Only an admin, or a user with 'Export / print' turned on, can print or export.");
        if (document.getElementById('ledgerPrintArea').style.display !== 'block') {
            return alert("Please view a ledger statement first.");
        }
        const who = document.getElementById('ledgerHeaderDetails').innerText || 'ledger';
        const period = document.getElementById('ledgerPeriodLabel').innerText || '';
        const rows = [['Ledger Account', who], ['Period', period], []];
        const table = document.getElementById('partyLedgerBody').closest('table');
        table.querySelectorAll('tr').forEach(tr => {
            const cells = [];
            tr.querySelectorAll('th, td').forEach(cell => {
                const clone = cell.cloneNode(true);
                clone.querySelectorAll('button').forEach(b => b.remove());
                cells.push(clone.innerText);
            });
            if (cells.some(c => c && c.trim() !== '')) rows.push(cells);
        });
        downloadCSV('ledger-' + who.replace(/[^a-z0-9]+/gi, '-').toLowerCase(), rows);
    }

    async function printLedger() {
        if (!isAdmin() && !hasPermission('exportPrint')) return alert("Only an admin, or a user with 'Export / print' turned on, can print or export.");
        const ledgerEl = document.getElementById('ledgerPrintArea');
        if (ledgerEl.style.display !== 'block') {
            return alert("Please view a party's ledger statement first.");
        }
        // Expanded to every row first: the ledger paginates on screen, so
        // without this only the page being viewed would be exported.
        const state = pageStateFor('ledgerStatement');
        const savedPage = state.page, savedSize = state.pageSize;
        state.page = 1;
        state.pageSize = 999999;
        if (lastLedger) openLedgerStatement(lastLedger.kind, lastLedger.id);
        try {
            const nameEl = document.getElementById('ledgerHeaderDetails');
            const title = (nameEl && nameEl.innerText.trim())
                ? ('Ledger \u2014 ' + nameEl.innerText.trim()) : 'Ledger Statement';

            // Turn the on-screen summary tiles into a real totals row at the
            // bottom of the printed table.
            const grab = id => {
                const el = document.getElementById(id);
                return el ? el.innerText.trim() : '';
            };
            const dr = grab('ledgerTopDebit'), cr = grab('ledgerTopCredit');
            const bal = grab('ledgerTopBalance'), balLabel = grab('ledgerTopBalanceLabel') || 'Closing Balance';

            const headRow = document.querySelector('#ledgerPrintArea thead tr:last-child');
            const heads = headRow
                ? [...headRow.children].filter(th => !th.classList.contains('no-print'))
                    .map(th => th.innerText.replace(/\s+/g, ' ').trim())
                : [];
            const appended = [];
            if (heads.length) {
                const findCol = re => heads.findIndex(h => re.test(h));
                const iDr = findCol(/debit/i), iCr = findCol(/credit/i);
                const totalRow = new Array(heads.length).fill('');
                totalRow[heads.length > 1 ? 1 : 0] = 'TOTAL';
                if (iDr >= 0) totalRow[iDr] = dr;
                if (iCr >= 0) totalRow[iCr] = cr;
                appended.push(totalRow);
                // Put the long label in the wide Particulars column rather
                // than the narrow Date column, where it overflowed the page.
                const balRow = new Array(heads.length).fill('');
                const labelCol = heads.length > 1 ? 1 : 0;
                balRow[labelCol] = balLabel.toUpperCase() + ': ' + bal;
                appended.push(balRow);
            }
            await printTablePdf('ledgerPrintArea', title, { appendRows: appended });
        } finally {
            state.page = savedPage;
            state.pageSize = savedSize;
            if (lastLedger) openLedgerStatement(lastLedger.kind, lastLedger.id);
        }
    }

    // ================================================================
    // FORMAL PRINT STYLE — an alternate look for Sales (Tax Invoice) and
    // Payment/Receipt (Voucher), matching a traditional Tally-style
    // printed layout. This is entirely separate from printInvoice()/
    // printInvoiceDoc() — the existing "Classic" style is completely
    // untouched, and this is only reachable via the new "Formal Print"
    // button, shown only for these three voucher types.
    // ================================================================
    function numberToWordsIndian(num) {
        const a = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten',
            'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
        const b = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
        function twoDigits(n) {
            if (n < 20) return a[n];
            return b[Math.floor(n / 10)] + (n % 10 ? ' ' + a[n % 10] : '');
        }
        function threeDigits(n) {
            if (n >= 100) return a[Math.floor(n / 100)] + ' Hundred' + (n % 100 ? ' ' + twoDigits(n % 100) : '');
            return twoDigits(n);
        }
        let n = Math.round(num);
        if (n === 0) return 'Zero';
        let str = '';
        const crore = Math.floor(n / 10000000); n %= 10000000;
        const lakh = Math.floor(n / 100000); n %= 100000;
        const thousand = Math.floor(n / 1000); n %= 1000;
        const hundred = n;
        if (crore) str += threeDigits(crore) + ' Crore ';
        if (lakh) str += threeDigits(lakh) + ' Lakh ';
        if (thousand) str += threeDigits(thousand) + ' Thousand ';
        if (hundred) str += threeDigits(hundred) + ' ';
        return str.trim();
    }

    const FORMAL_COMPANY_GSTIN = '21AFGFS0227N1Z2';

    // Single entry point for the one Print button in the invoice modal.
    // Reads the Style dropdown (only shown/relevant for Sales/Payment/
    // Receipt) and routes to whichever print path was chosen — Classic
    // is the existing printInvoiceDoc() flow, completely unchanged;
    // Formal is the new alternate layout, also unchanged by this change.
    // Builds the invoice as a real PDF rather than screenshotting the
    // on-screen layout. The old image route produced the squeezed, broken
    // output — narrow columns wrapping one letter per line, the tax summary
    // overlapping — because it captured a layout meant for a phone screen
    // and forced it onto A4.
    async function printInvoiceCurrentStyle() {
        if (!isAdmin() && !hasPermission('exportPrint')) {
            return alert("Only an admin, or a user with 'Export / print' turned on, can print or export.");
        }
        const txn = transactions.find(t => t.id == openInvoiceTxnId);
        if (!txn) return alert('Open an invoice first.');

        const isDN = !!txn.deliveryNote;
        const isSale = (txn.type === 'Sales');
        const isPurchase = (txn.type === 'Purchase' || txn.type === 'RawPurchase');

        // Payments and Receipts have no line items, so they get their own
        // voucher layout rather than an empty goods-invoice grid.
        if (txn.type === 'Payment' || txn.type === 'Receipt') {
            const isReceipt = (txn.type === 'Receipt');
            const pObj = parties.find(p => p.id == txn.partyId);
            const ref = txn.refInvoiceId
                ? transactions.find(t => t.id == txn.refInvoiceId) : null;

            const against = [{
                invNo: txn.refInvoiceNo || (ref ? ref.invNo : '') || 'On Account',
                date: ref ? ref.date : '',
                invAmount: ref ? ref.grandTotal : null,
                paid: Number(txn.grandTotal) || 0
            }];

            // How much of that invoice is still outstanding after this
            // voucher — the question the person holding it will ask next.
            let balanceNote = '';
            if (ref) {
                const due = invoiceOutstanding(ref);
                balanceNote = due > 0.004
                    ? `Balance still due on ${ref.invNo}: \u20B9${SarvaDocs.money(due)}`.replace('\u20B9', 'Rs. ')
                    : `${ref.invNo} is now fully settled.`;
            }

            const vbytes = SarvaDocs.buildVoucherPDF({
                docTitle: isReceipt ? 'RECEIPT VOUCHER' : 'PAYMENT VOUCHER',
                numberLabel: isReceipt ? 'Receipt No.' : 'Payment No.',
                partyLabel: isReceipt ? 'Received From' : 'Paid To',
                totalLabel: isReceipt ? 'Total Received' : 'Total Paid',
                leftSign: isReceipt ? "Receiver's Signature" : "Recipient's Signature",
                sellerName: 'Sarvadharani Seeds',
                sellerAddress: getCompanyAddress() || '',
                sellerGstin: '21AFGFS0227N1Z2',
                sellerPhone: getCompanyMobile() || '',
                invNo: txn.invNo || '',
                date: txn.date || '',
                accountName: txn.accountName || '',
                mode: 'Cash / Bank',
                partyName: txn.partyName || txn.accountName || '',
                partyAddress: (pObj && pObj.address) ? pObj.address : '',
                against: against,
                amount: Number(txn.grandTotal) || 0,
                amountWords: amountInWords(txn.grandTotal, 'INR'),
                balanceNote: balanceNote,
                narration: txn.narration || '',
                footerNote: 'This is a Computer Generated Voucher'
            });
            const vname = String(txn.invNo || 'Voucher').replace(/[^\w.-]+/g, '_') + '.pdf';
            if (SarvaPDF.supportsShare()) await SarvaPDF.share(vbytes, vname, txn.invNo || 'Voucher');
            else SarvaPDF.open(vbytes);
            return;
        }
        const isExempt = (txn.taxType === 'EXEMPT');
        const isInter = (txn.taxType === 'INTER');
        const partyObj = parties.find(p => p.id == txn.partyId);

        // Same master-rate basis the GST reports use when the invoice was
        // opened from there, so the two can never disagree.
        const useMaster = (invoiceLastRateBasis === 'master');

        let taxable = 0, taxTotal = 0;
        const items = (txn.items || []).map(it => {
            const qty = Number(it.qty) || 0;
            const base = useMaster && it.masterRateAtSale != null
                ? Number(it.masterRateAtSale) : (Number(it.inclRate) || 0);
            const gr = Number(it.gstRate) || 0;
            const excl = (!isExempt && gr > 0) ? base / (1 + gr / 100) : base;
            taxable += excl * qty;
            taxTotal += (!isExempt && gr > 0) ? (base * qty - excl * qty) : 0;
            return {
                name: it.name || '', hsn: it.hsn || '',
                gstLabel: isExempt ? '-' : (gr + ' %'),
                qtyLabel: qty + ' ' + (it.uom || ''),
                rate: base,            // inclusive of tax
                exRate: excl,          // exclusive, shown in its own column
                uom: it.uom || '', amount: base * qty
            };
        });

        const lineSum = taxable + taxTotal;
        const shownTotal = useMaster ? lineSum : (Number(txn.grandTotal) || 0);
        // The stored total already has the discount removed, so it must be
        // added back before comparing — otherwise the discount would show
        // twice: once as its own line and again inside Round Off.
        const roundOff = useMaster ? 0
            : (shownTotal + (Number(txn.discount) || 0) - lineSum);

        const totalLines = [{ label: 'Taxable Value', value: taxable }];
        if (!isExempt && taxTotal > 0.004) {
            if (isInter) totalLines.push({ label: 'IGST', value: taxTotal });
            else {
                totalLines.push({ label: 'CGST', value: taxTotal / 2 });
                totalLines.push({ label: 'SGST', value: taxTotal / 2 });
            }
        }
        // Discount shown as its own deduction line, so the customer sees the
        // familiar item rates AND the reduction that was given.
        const discOnInvoice = Number(txn.discount) || 0;
        if (discOnInvoice > 0.004) {
            totalLines.push({ label: 'Less: Discount', value: -discOnInvoice });
        }
        if (Math.abs(roundOff) >= 0.005) totalLines.push({ label: 'Round Off', value: roundOff });

        // Tax summary grouped by GST rate — one row per rate actually used,
        // which is the form a GST return expects.
        const buckets = {};
        (txn.items || []).forEach(it => {
            const gr = Number(it.gstRate) || 0;
            if (isExempt || gr <= 0) return;
            const qty = Number(it.qty) || 0;
            const base = useMaster && it.masterRateAtSale != null
                ? Number(it.masterRateAtSale) : (Number(it.inclRate) || 0);
            const mrp = base * qty;
            const ex = mrp / (1 + gr / 100);
            if (!buckets[gr]) buckets[gr] = { taxable: 0, tax: 0 };
            buckets[gr].taxable += ex;
            buckets[gr].tax += (mrp - ex);
        });
        const rateKeys = Object.keys(buckets).sort((a, b) => a - b);
        let taxRows = null, taxNote = null, taxWords = null;
        if (rateKeys.length === 0) {
            taxNote = 'Nil rated / exempt supply \u2014 no GST charged.';
            taxWords = 'Nil';
        } else {
            taxRows = rateKeys.map(k => {
                const bk = buckets[k];
                const half = Number(k) / 2;
                return [
                    SarvaDocs.money(bk.taxable),
                    isInter ? '-' : half + '%',
                    isInter ? '-' : SarvaDocs.money(bk.tax / 2),
                    isInter ? '-' : half + '%',
                    isInter ? '-' : SarvaDocs.money(bk.tax / 2),
                    SarvaDocs.money(bk.tax)
                ];
            });
            if (rateKeys.length > 1) {
                taxRows.push([
                    SarvaDocs.money(taxable), '', isInter ? '-' : SarvaDocs.money(taxTotal / 2),
                    '', isInter ? '-' : SarvaDocs.money(taxTotal / 2), SarvaDocs.money(taxTotal)
                ]);
            }
            taxWords = amountInWords(taxTotal, 'INR');
        }

        const bank = [];
        const bName = getCompanyBankName(), bAcc = getCompanyBankAcc(), bIfsc = getCompanyBankIfsc();
        if (bName || bAcc || bIfsc) {
            bank.push("A/c Holder's Name : Sarvadharani Seeds");
            if (bName) bank.push('Bank Name : ' + bName);
            if (bAcc) bank.push('A/c No. : ' + bAcc);
            if (bIfsc) bank.push('Branch & IFS Code : ' + bIfsc);
        }

        const bytes = SarvaDocs.buildInvoicePDF({
            // A voucher made from a custom voucher type prints under that type's
            // own name (e.g. SALES ORDER) rather than TAX INVOICE.
            isPurchase: isPurchase,
            docTitle: isDN ? 'DELIVERY NOTE'
                : txn.customVoucherTypeId
                    ? customVoucherTitle(txn)
                    : isPurchase ? 'PURCHASE INVOICE' : 'TAX INVOICE',
            numberLabel: isDN ? 'Challan No.' : 'Invoice No.',
            // Fixed defaults for the header boxes; Delivery Note is left blank.
            payTerms: isDN ? '' : 'Cash / Bank',
            refNo: txn.invNo || '',
            otherRef: 'N/A',
            termsOfDelivery: 'N/A',
            grandLabel: isDN ? 'Value of Goods' : 'Total',
            sellerName: 'Sarvadharani Seeds',
            sellerAddress: getCompanyAddress() || '',
            sellerGstin: '21AFGFS0227N1Z2',
            sellerPhone: getCompanyMobile() || '',
            invNo: txn.invNo || '',
            date: txn.date || '',
            partyName: txn.partyName || txn.accountName || 'Retail Sale',
            partyAddress: (partyObj && partyObj.address) ? partyObj.address : '',
            partyGstin: (partyObj && partyObj.gstin) ? String(partyObj.gstin).trim() : '',
            items: items,
            totalLines: totalLines,
            grandTotal: shownTotal,
            amountWords: amountInWords(shownTotal, 'INR'),
            taxRows: taxRows,
            taxNote: taxNote,
            taxWords: taxWords,
            payment: (() => {
                // Delivery Notes aren't billed, and the master-rate copy is
                // for filing rather than collection, so neither shows a
                // payment position.
                if (isDN || useMaster) return null;
                const due = invoiceOutstanding(txn);
                const total = Number(txn.grandTotal) || 0;
                const received = Math.max(0, total - due);
                if (received <= 0.004 && due <= 0.004) return null;
                return {
                    received: received,
                    due: due,
                    label: due <= 0.004 ? 'PAID IN FULL'
                         : (received > 0.004 ? 'PART PAID' : 'UNPAID')
                };
            })(),
            sellerTin: getCompanyTin() || '',
            placeOfSupply: 'Odisha',
            jurisdiction: 'RAYAGADA',
            bank: bank,
            narration: txn.narration || '',
            footerNote: isDN
                ? 'Delivery Note \u2014 dispatch record only. Not a tax invoice; no GST charged.'
                : 'This is a Computer Generated Invoice'
        });

        const name = String(txn.invNo || 'Invoice').replace(/[^\w.-]+/g, '_') + '.pdf';
        if (SarvaPDF.supportsShare()) await SarvaPDF.share(bytes, name, txn.invNo || 'Invoice');
        else SarvaPDF.open(bytes);
    }

    // Renders the Formal print layout INSIDE this same page, in a full-
    // screen overlay with its own sticky Close button — deliberately NOT
    // a new window/tab. window.open() is unreliable on mobile: many phone
    // browsers and installed PWAs don't give a real closeable tab, they
    // just replace the current view with no way to navigate back, which
    // is exactly the "stuck, had to force-close the app" problem this
    // fixes. Closing this overlay always returns to the exact same app
    // state you were in before, with nothing to get trapped inside.
    function printFormalStyle() {
        if (!currentPrintTxnId) return;
        const txn = transactions.find(t => t.id == currentPrintTxnId);
        if (!txn) return;
        const html = (txn.type === 'Sales') ? buildFormalTaxInvoiceHtml(txn) : buildFormalVoucherHtml(txn);
        if (!html) return;

        document.getElementById('formalPrintContent').innerHTML = html;
        document.getElementById('formalPrintOverlay').style.display = 'flex';
        document.getElementById('formalPrintOverlay').style.flexDirection = 'column';
        document.body.classList.add('printing-formal');
        window.scrollTo(0, 0);
    }

    function closeFormalPrintOverlay() {
        document.getElementById('formalPrintOverlay').style.display = 'none';
        document.getElementById('formalPrintContent').innerHTML = '';
        document.body.classList.remove('printing-formal');
    }

    function printFormalDoc() {
        const txn = transactions.find(t => t.id == currentPrintTxnId);
        const node = document.getElementById('formalPrintContent');
        smartPrint(node, (txn && txn.invNo) || 'Voucher', () => window.print());
    }

    // ---- Formal Voucher (Payment / Receipt) — matches a TallyPrime-style
    // Receipt/Payment Voucher: header, No./Dated, a Particulars/Amount
    // table with the party + reference shown, "Through" account, amount
    // in words, and a signature line. ----
    function buildFormalVoucherHtml(txn) {
        const isReceipt = (txn.type === 'Receipt');
        const address = getCompanyAddress();
        const mobile = getCompanyMobile();
        const refLine = txn.refInvoiceNo ? ` <span class="small">Agst Ref&nbsp;${escapeHtml(txn.refInvoiceNo)}</span>` : '';
        return `
            <div class="outer" style="padding:16px;">
                <div class="center bold" style="font-size:15px;">Sarvadharani seeds</div>
                ${address ? `<div class="center small">${escapeHtml(address)}</div>` : ''}
                ${mobile ? `<div class="center small">Mobile: ${escapeHtml(mobile)}</div>` : ''}
                <div class="center small">GSTIN: ${FORMAL_COMPANY_GSTIN}</div>
                <div class="center bold" style="margin-top:10px; font-size:14px;">${isReceipt ? 'Receipt Voucher' : 'Payment Voucher'}</div>

                <table class="no-border" style="margin-top:14px;">
                    <tr>
                        <td class="no-border" style="width:50%;">No. : <strong>${escapeHtml(txn.invNo)}</strong></td>
                        <td class="no-border right">Dated : <strong>${txn.date}${txn.id ? ' &middot; ' + escapeHtml(new Date(Number(txn.id)).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })) : ''}</strong></td>
                    </tr>
                </table>

                <table style="margin-top:10px;">
                    <tr>
                        <th style="width:70%; text-align:left;">Particulars</th>
                        <th class="right">Amount</th>
                    </tr>
                    <tr>
                        <td>
                            <div class="bold">Account :</div>
                            <div style="padding-left:14px; margin-top:4px;">
                                ${escapeHtml(txn.partyName || 'Cash Party')}${refLine}
                            </div>
                        </td>
                        <td class="right" style="vertical-align:top;">\u20B9${money(txn.grandTotal)}</td>
                    </tr>
                    <tr>
                        <td colspan="2" style="height:60px;"></td>
                    </tr>
                </table>

                <table class="no-border" style="margin-top:14px;">
                    <tr>
                        <td class="no-border" style="width:15%;">Through :</td>
                        <td class="no-border">${escapeHtml(txn.accountName || 'Cash')}</td>
                    </tr>
                </table>

                <table style="margin-top:6px;">
                    <tr>
                        <td style="width:75%;">
                            <span class="bold">Amount (in words) :</span><br>
                            INR ${numberToWordsIndian(txn.grandTotal)} Only
                        </td>
                        <td class="right bold" style="vertical-align:bottom; font-size:14px;">&#8377; ${money(txn.grandTotal)}</td>
                    </tr>
                </table>

                <div style="margin-top:70px; text-align:right;">
                    <div class="small">Authorised Signatory</div>
                </div>
            </div>
        `;
    }

    // ---- Formal Tax Invoice (Sales) — matches a traditional GST tax
    // invoice layout: bordered header box with company + buyer/consignee
    // details, invoice metadata, a line-item table with HSN/GST/Rate/
    // Amount, a tax breakup table (Taxable/CGST/SGST/Total), amount in
    // words, bank details, and a signature line. ----
    function buildFormalTaxInvoiceHtml(txn) {
        const party = parties.find(p => p.id == txn.partyId);
        const address = getCompanyAddress();
        const mobile = getCompanyMobile();
        const tin = getCompanyTin();
        const bankName = getCompanyBankName();
        const bankAcc = getCompanyBankAcc();
        const bankIfsc = getCompanyBankIfsc();
        const isIntra = (txn.taxType !== 'INTER'); // CGST+SGST unless explicitly inter-state
        const halfTax = txn.totalTax / 2;

        const itemRows = (txn.items || []).map(it => `
            <tr>
                <td class="center">${escapeHtml(it.hsn || '')}</td>
                <td>${escapeHtml(it.name || 'Item')}</td>
                <td class="center">${it.gstRate || 0}%</td>
                <td class="right">${it.qty || 0} ${escapeHtml(it.uom || '')}</td>
                <td class="right">${(typeof it.inclRate === 'number' ? it.inclRate : 0).toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>
                <td class="right">${(typeof it.lineTotal === 'number' ? it.lineTotal : 0).toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>
            </tr>
        `).join('');

        const dueAmt = invoiceOutstanding(txn);
        const paidAmt = txn.grandTotal - dueAmt;

        return `
            <div class="title">TAX INVOICE</div>
            <div class="outer">
                <table class="no-border">
                    <tr>
                        <td class="no-border" style="width:60%; border-right:1px solid #000;">
                            <div class="bold" style="font-size:14px;">Sarvadharani seeds</div>
                            ${address ? `<div class="small">${escapeHtml(address)}</div>` : ''}
                            <div class="small">GSTIN/UIN: ${FORMAL_COMPANY_GSTIN}</div>
                            ${tin ? `<div class="small">TIN No ${escapeHtml(tin)}</div>` : ''}
                            ${mobile ? `<div class="small">Contact: ${escapeHtml(mobile)}</div>` : ''}
                        </td>
                        <td class="no-border" style="width:40%; overflow:hidden;">
                            <div style="display:flex; gap:4px;">
                                <div class="small" style="flex:1; min-width:0; overflow-wrap:break-word;">Invoice No.<br><strong>${escapeHtml(txn.invNo)}</strong></div>
                                <div class="small" style="flex:1; min-width:0;">Dated<br><strong>${txn.date}${txn.id ? ' &middot; ' + escapeHtml(new Date(Number(txn.id)).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })) : ''}</strong></div>
                            </div>
                        </td>
                    </tr>
                </table>
                <table class="no-border" style="border-top:1px solid #000;">
                    <tr>
                        <td class="no-border">
                            <div class="small bold">Buyer (Bill to)</div>
                            <div class="bold">${escapeHtml(txn.partyName)}</div>
                            ${party && party.address ? `<div class="small">${escapeHtml(party.address)}</div>` : ''}
                            ${party && party.gstin ? `<div class="small">GSTIN/UIN: ${escapeHtml(party.gstin)}</div>` : ''}
                            ${party && party.phone ? `<div class="small">Contact: ${escapeHtml(party.phone)}</div>` : ''}
                        </td>
                    </tr>
                </table>

                <div class="itemTableScroll">
                <table style="border-top:1px solid #000;">
                    <tr>
                        <th class="center small">HSN/SAC</th>
                        <th class="small">Description of Goods</th>
                        <th class="center small">GST Rate</th>
                        <th class="right small">Quantity</th>
                        <th class="right small">Rate (Incl. Tax)</th>
                        <th class="right small">Amount</th>
                    </tr>
                    ${itemRows}
                    <tr>
                        <td colspan="5" class="right bold no-border">Total</td>
                        <td class="right bold">\u20B9${money(txn.grandTotal)}</td>
                    </tr>
                </table>
                </div>

                <table class="no-border">
                    <tr>
                        <td class="no-border" colspan="2">
                            <span class="bold small">Amount Chargeable (in words):</span><br>
                            <span class="small">INR ${numberToWordsIndian(txn.grandTotal)} Only</span>
                        </td>
                    </tr>
                </table>

                <table style="border-top:1px solid #000;">
                    <tr>
                        <th class="small">Taxable Value</th>
                        <th class="small" colspan="2">CGST</th>
                        <th class="small" colspan="2">SGST/UTGST</th>
                        <th class="small">Total Tax</th>
                    </tr>
                    <tr>
                        <td class="right">${money(txn.taxable)}</td>
                        <td class="center small">${isIntra ? (txn.items[0] ? (txn.items[0].gstRate / 2) : 0) : 0}%</td>
                        <td class="right">${isIntra ? halfTax.toLocaleString('en-IN', {minimumFractionDigits: 2}) : '0.00'}</td>
                        <td class="center small">${isIntra ? (txn.items[0] ? (txn.items[0].gstRate / 2) : 0) : 0}%</td>
                        <td class="right">${isIntra ? halfTax.toLocaleString('en-IN', {minimumFractionDigits: 2}) : '0.00'}</td>
                        <td class="right bold">${money(txn.totalTax)}</td>
                    </tr>
                </table>

                ${dueAmt > 0.001 || paidAmt > 0.001 ? `
                <table class="no-border" style="border-top:1px solid #000;">
                    <tr>
                        <td class="no-border right small">Paid: <strong>\u20B9${paidAmt.toLocaleString('en-IN', {minimumFractionDigits: 2})}</strong> &nbsp;&nbsp; Balance Due: <strong>\u20B9${dueAmt.toLocaleString('en-IN', {minimumFractionDigits: 2})}</strong></td>
                    </tr>
                </table>` : ''}

                <table class="no-border" style="border-top:1px solid #000;">
                    <tr>
                        <td class="no-border small" style="width:60%;">
                            ${(bankName || bankAcc || bankIfsc) ? `
                                <span class="bold">Company's Bank Details</span><br>
                                ${bankName ? `Bank Name: ${escapeHtml(bankName)}<br>` : ''}
                                ${bankAcc ? `A/c No.: ${escapeHtml(bankAcc)}<br>` : ''}
                                ${bankIfsc ? `Branch &amp; IFSC Code: ${escapeHtml(bankIfsc)}` : ''}
                            ` : ''}
                        </td>
                        <td class="no-border right" style="vertical-align:bottom;">
                            <div class="small">for Sarvadharani seeds</div>
                            <div style="margin-top:50px;" class="small">Authorised Signatory</div>
                        </td>
                    </tr>
                </table>
            </div>
            <div class="center small" style="margin-top:6px;">This is a Computer Generated Invoice</div>
        `;
    }


    function printInvoiceDoc() {
        if (!canPrintHere()) return;
        if (!isAdmin() && !hasPermission('exportPrint')) return alert("Only an admin, or a user with 'Export / print' turned on, can print or export.");
        document.body.classList.add('printing-invoice');
        // The preview may be scaled down to fit the screen; paper output
        // must always print at full size.
        const prevScale = clearInvoiceScale();
        const boxEl = document.querySelector('#invoiceModal .invoice-box');
        const wasScreen = boxEl && boxEl.classList.contains('screen-view');
        if (boxEl) boxEl.classList.remove('screen-view');
        const cleanup = () => {
            document.body.classList.remove('printing-invoice');
            if (boxEl && wasScreen) boxEl.classList.add('screen-view');
            restoreInvoiceScale(prevScale);
            window.removeEventListener('afterprint', cleanup);
        };
        window.addEventListener('afterprint', cleanup);
        const txn = transactions.find(t => t.id == currentPrintTxnId);
        const invoiceBox = document.querySelector('#invoiceModal .invoice-box');
        smartPrint(invoiceBox, (txn && txn.invNo) || 'Invoice', () => {
            window.print();
            setTimeout(cleanup, 1000);
        }).then(() => {
            // Always clean up now. This used to be standalone-only, because a
            // browser tab went through window.print() and relied on the
            // afterprint event instead — but the PDF path runs in the
            // browser too now, and afterprint never fires for it, which would
            // leave print-only styling stuck on the live screen.
            cleanup();
        });
    }
    // ---------------------------------------------------

    // Refills the Stock Group and Ledger Group dropdown selects (on the
    // Item form and the Account form) from current data, keeping whatever
    // was already chosen selected.
    function populateGroupDropdowns() {
        const itemGroupSel = document.getElementById('itemGroup');
        const prevItemGroup = itemGroupSel.value;
        itemGroupSel.innerHTML = '<option value="">-- Select Group --</option>';
        stockGroups.forEach(g => itemGroupSel.insertAdjacentHTML('beforeend', `<option value="${g.id}">${escapeHtml(g.name)}</option>`));
        if (prevItemGroup) itemGroupSel.value = prevItemGroup;

        const acctGroupSel = document.getElementById('acctGroup');
        const prevAcctGroup = acctGroupSel.value;
        acctGroupSel.innerHTML = '<option value="">-- Select Group --</option>';
        ledgerGroups.forEach(g => acctGroupSel.insertAdjacentHTML('beforeend', `<option value="${g.id}">${escapeHtml(g.name)} (${g.nature})</option>`));
        if (prevAcctGroup) acctGroupSel.value = prevAcctGroup;

        const pGroupSel = document.getElementById('pGroup');
        const prevPGroup = pGroupSel.value;
        pGroupSel.innerHTML = '<option value="">-- Select Group --</option>';
        ledgerGroups.forEach(g => pGroupSel.insertAdjacentHTML('beforeend', `<option value="${g.id}">${escapeHtml(g.name)} (${g.nature})</option>`));
        if (prevPGroup) pGroupSel.value = prevPGroup;
    }

    // Renders the Stock Groups and Ledger Groups management tables, each
    // showing how many items/ledgers currently sit in that group.
    // Drill-down: list items filed under a stock group.
    function viewGroupStock(groupId) {
        const g = stockGroups.find(s => s.id == groupId);
        if (!g) return;
        document.getElementById('groupStockPanelTitle').innerText = `Items in "${g.name}"`;

        const body = document.getElementById('groupStockBody');
        body.innerHTML = '';
        const items = stockItems.filter(i => i.groupId == groupId);

        if (items.length === 0) {
            body.innerHTML = '<tr><td colspan="5" style="text-align:center; color:var(--text-muted);">No items in this group yet.</td></tr>';
        }
        items.forEach(i => {
            const val = i.qty * i.rate;
            body.insertAdjacentHTML('beforeend', `
                <tr onclick="viewStockItem(${i.id})" style="cursor:pointer;" title="View item summary">
                    <td><strong>${escapeHtml(i.name)}</strong></td>
                    <td>${escapeHtml(i.hsn)}</td>
                    <td style="color:${i.qty < 5 ? 'var(--danger)' : 'var(--success)'}; font-weight:bold;">${i.qty} ${escapeHtml(i.uom)}</td>
                    <td>\u20B9${i.rate.toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>
                    <td>\u20B9${val.toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>
                </tr>
            `);
        });
        openPanel('panelGroupStock');
    }

    // Single item: headline summary + every transaction touching it.
    let currentStockItemViewId = null;
    function onIvPeriodChange() {
        const wrap = document.getElementById('ivPeriodCustomWrap');
        if (wrap) wrap.style.display = (document.getElementById('ivPeriod').value === 'custom') ? 'flex' : 'none';
        viewStockItem(currentStockItemViewId);
    }

    function viewStockItem(itemId) {
        currentStockItemViewId = itemId;
        const item = stockItems.find(s => s.id == itemId);
        if (!item) return;
        document.getElementById('itemViewTitle').innerText = item.name;
        document.getElementById('ivMeta').innerHTML =
            `HSN: <strong>${escapeHtml(item.hsn)}</strong> &nbsp;|&nbsp; Unit: <strong>${escapeHtml(item.uom)}</strong> `
            + `&nbsp;|&nbsp; GST: <strong>${item.gstRate}%</strong> &nbsp;|&nbsp; Group: <strong>${escapeHtml(getStockGroupName(item.groupId))}</strong>`;

        let purchased = 0, sold = 0, rawPurchased = 0;
        const rows = [];
        const openingAsOf = item.openingAsOf || '2000-01-01';
        transactions.forEach(t => {
            if (!t.items) return;
            if (t.optional || t.deliveryNote || t.conversion) return; // optional/delivery/conversion stay off the main item view
            t.items.forEach(line => {
                if (line.itemId != itemId) return;
                // Purchased/Sold only count from this item's own opening-
                // balance date onward — same as the In Stock figure itself
                // (see netLedgerQtyByItem) — so Opening + Purchased - Sold
                // still reconciles to In Stock after a financial year
                // rollover. The transaction list below stays unfiltered:
                // past vouchers are never deleted or hidden, only excluded
                // from this running total once they're folded into Opening.
                if (!(t.date < openingAsOf)) {
                    if (t.type === 'Purchase') purchased += line.qty;
                    if (t.type === 'RawPurchase') rawPurchased += line.qty;
                    if (t.type === 'Sales') sold += line.qty;
                }
                rows.push({ date: t.date, type: t.rawPurchase ? 'Raw Purchase' : t.type, invNo: t.invNo, party: t.partyName, partyId: t.partyId,
                            qty: line.qty, uom: line.uom, rate: line.inclRate,
                            amount: line.lineTotal != null ? line.lineTotal : line.inclRate * line.qty,
                            openId: t.id });
            });
        });

        document.getElementById('ivStock').innerText = `${item.qty} ${item.uom}`;
        document.getElementById('ivStock').style.color = item.qty < 0 ? 'var(--danger)' : 'var(--accent)';
        document.getElementById('ivOpening').innerText = `${item.openingQty || 0} ${item.uom}`;
        document.getElementById('ivOpeningAsOf').innerText = item.openingAsOf ? `as of ${item.openingAsOf} (FY close)` : '';
        document.getElementById('ivOpeningResetWrap').style.display = (item.openingQty || 0) === 0 ? 'none' : 'block';
        document.getElementById('ivPurch').innerText = `${purchased} ${item.uom}`;
        document.getElementById('ivRawPurch').innerText = `${rawPurchased} ${item.uom}`;
        document.getElementById('ivSold').innerText = `${sold} ${item.uom}`;
        document.getElementById('ivValue').innerText = `\u20B9${(item.qty * item.rate).toLocaleString('en-IN', {minimumFractionDigits: 2})}`;

        // Period-scoped figures — a separate question from the lifetime
        // totals above. Amount Sold here is the ACTUAL amount on each sale
        // voucher (r.amount, the same figure the transactions table below
        // already shows per line) — not a GST-adjusted figure. This used to
        // back-calculate a GST-exclusive "Taxable Value" instead, matching
        // the GST Liability report's own convention; that's the right basis
        // FOR that report specifically, but here the point is simpler: what
        // did this item actually bring in during the period, as charged.
        const periodSel = document.getElementById('ivPeriod');
        const periodVal = periodSel ? periodSel.value : '';
        const periodStatsWrap = document.getElementById('ivPeriodStats');
        if (periodVal) {
            const range = periodRange(periodVal,
                document.getElementById('ivPeriodFrom').value,
                document.getElementById('ivPeriodTo').value);
            // "Purchased" mirrors the SAME distinction the lifetime Total
            // Purchased tile makes \u2014 Raw Purchase is tracked separately
            // (as Total Raw Purchased) and isn't folded in here either.
            let periodSoldQty = 0, periodAmount = 0, periodPurchasedQty = 0;
            rows.forEach(r => {
                if (!inRange(r.date, range)) return;
                if (r.type === 'Sales') {
                    periodSoldQty += r.qty;
                    periodAmount += r.amount;
                } else if (r.type === 'Purchase') {
                    periodPurchasedQty += r.qty;
                }
            });
            document.getElementById('ivPeriodSold').innerText = `${periodSoldQty} ${item.uom}`;
            document.getElementById('ivPeriodTaxable').innerText =
                `\u20B9${periodAmount.toLocaleString('en-IN', {minimumFractionDigits: 2, maximumFractionDigits: 2})}`;
            document.getElementById('ivPeriodPurchased').innerText = `${periodPurchasedQty} ${item.uom}`;
            periodStatsWrap.style.display = 'grid';
        } else {
            periodStatsWrap.style.display = 'none';
        }

        const body = document.getElementById('itemTxnBody');
        body.innerHTML = '';
        if (rows.length === 0) {
            body.innerHTML = '<tr><td colspan="8" style="text-align:center; color:var(--text-muted);">No transactions for this item yet.</td></tr>';
        } else {
            rows.sort((a, b) => new Date(b.date) - new Date(a.date));
            rows.forEach(r => {
                const color = r.type === 'Sales' ? 'var(--success)' : 'var(--accent)';
                body.insertAdjacentHTML('beforeend', `
                    <tr style="cursor:pointer;" title="Open invoice">
                        <td onclick="printInvoice(${r.openId})">${r.date}</td>
                        <td onclick="printInvoice(${r.openId})" style="color:${color}; font-weight:bold;">${r.type}</td>
                        <td onclick="printInvoice(${r.openId})">${escapeHtml(r.invNo)}</td>
                        <td style="color:var(--accent); text-decoration:underline;" onclick="event.stopPropagation(); openPartyLedgerFromReport(${r.partyId})" title="Open party ledger">${escapeHtml(r.party)}</td>
                        <td onclick="printInvoice(${r.openId})">${r.qty} ${escapeHtml(r.uom)}</td>
                        <td onclick="printInvoice(${r.openId})">\u20B9${money(r.rate)}</td>
                        <td onclick="printInvoice(${r.openId})" style="font-weight:bold;">\u20B9${money(r.amount)}</td>
                    </tr>
                `);
            });
        }
        openPanel('panelStockItemView');
    }

    function renderGroupTables() {
        const sgBody = document.getElementById('stockGroupsBody');
        sgBody.innerHTML = '';
        if (stockGroups.length === 0) {
            sgBody.innerHTML = '<tr><td colspan="3" style="text-align:center; color:var(--text-muted);">No stock groups yet.</td></tr>';
        }
        stockGroups.forEach(g => {
            const count = stockItems.filter(i => i.groupId == g.id).length;
            sgBody.insertAdjacentHTML('beforeend', `
                <tr style="cursor:pointer;">
                    <td onclick="viewGroupStock(${g.id})"><strong>${escapeHtml(g.name)}</strong></td>
                    <td onclick="viewGroupStock(${g.id})">${count}</td>
                    <td style="display:flex; gap:6px;">
                        <button onclick="event.stopPropagation(); editStockGroup(${g.id})" style="padding:4px 10px; font-size:0.75rem; width:auto;">Edit</button>
                        <button onclick="event.stopPropagation(); deleteStockGroup(${g.id})" class="btn-danger" style="padding:4px 10px; font-size:0.75rem;">Delete</button>
                    </td>
                </tr>
            `);
        });

        const lgBody = document.getElementById('ledgerGroupsBody');
        lgBody.innerHTML = '';
        if (ledgerGroups.length === 0) {
            lgBody.innerHTML = '<tr><td colspan="4" style="text-align:center; color:var(--text-muted);">No ledger groups yet.</td></tr>';
        }
        ledgerGroups.forEach(g => {
            const acctCount = accounts.filter(a => a.groupId == g.id).length;
            const partyCount = parties.filter(p => p.groupId == g.id).length;
            const count = acctCount + partyCount;
            lgBody.insertAdjacentHTML('beforeend', `
                <tr onclick="viewGroupLedgers(${g.id})" style="cursor:pointer;">
                    <td><strong>${escapeHtml(g.name)}</strong></td>
                    <td>${escapeHtml(g.nature || '-')}</td>
                    <td>${count}</td>
                    <td style="display:flex; gap:6px;">
                        <button onclick="event.stopPropagation(); editLedgerGroup(${g.id})" style="padding:4px 10px; font-size:0.75rem; width:auto;">Edit</button>
                        <button onclick="event.stopPropagation(); deleteLedgerGroup(${g.id})" class="btn-danger" style="padding:4px 10px; font-size:0.75rem;">Delete</button>
                    </td>
                </tr>
            `);
        });
    }

    // Shows every ledger (party or cash/bank account) filed under a clicked
    // Ledger Group, each row opening straight into that ledger's statement.
    let currentGroupLedgerId = null;

    function viewGroupLedgers(groupId) {
        const g = ledgerGroups.find(l => l.id == groupId);
        if (!g) return;
        currentGroupLedgerId = groupId;
        document.getElementById('groupLedgersPanelTitle').innerText = `Ledgers under "${g.name}"`;

        const body = document.getElementById('groupLedgersBody');
        body.innerHTML = '';

        const groupParties = parties.filter(p => p.groupId == groupId);
        const groupAccounts = accounts.filter(a => a.groupId == groupId);

        if (groupParties.length === 0 && groupAccounts.length === 0) {
            body.innerHTML = '<tr><td colspan="4" style="text-align:center; color:var(--text-muted);">No ledgers in this group yet.</td></tr>';
        }

        groupParties.forEach(p => {
            const pTxns = transactions.filter(t => t.partyId == p.id);
            const dr = pTxns.filter(t => t.type === 'Sales' || t.type === 'Payment').reduce((a, c) => a + c.grandTotal, 0);
            const cr = pTxns.filter(t => t.type === 'Purchase' || t.type === 'RawPurchase' || t.type === 'Receipt').reduce((a, c) => a + c.grandTotal, 0);
            const net = dr - cr;
            const balTxt = net > 0 ? `\u20B9${net.toLocaleString('en-IN', {minimumFractionDigits: 2})} (Dr)` : net < 0 ? `\u20B9${Math.abs(net).toLocaleString('en-IN', {minimumFractionDigits: 2})} (Cr)` : 'Settled';
            const balColor = net > 0 ? 'var(--accent)' : net < 0 ? 'var(--danger)' : 'var(--text-muted)';
            body.insertAdjacentHTML('beforeend', `
                <tr style="cursor:pointer;">
                    <td onclick="openLedgerStatement('party', ${p.id})"><strong>${escapeHtml(p.name)}</strong></td>
                    <td onclick="openLedgerStatement('party', ${p.id})"><span class="ledger-type-badge">Party (${escapeHtml(p.type)})</span></td>
                    <td onclick="openLedgerStatement('party', ${p.id})" style="color:${balColor}; font-weight:bold;">${balTxt}</td>
                    <td><button onclick="event.stopPropagation(); deletePartyFromGroup(${p.id})" class="btn-danger" style="padding:4px 10px; font-size:0.75rem;">Delete</button></td>
                </tr>
            `);
        });

        groupAccounts.forEach(a => {
            const bal = accountBalance(a.id);
            body.insertAdjacentHTML('beforeend', `
                <tr style="cursor:pointer;">
                    <td onclick="openLedgerStatement('account', ${a.id})"><strong>${escapeHtml(a.name)}</strong></td>
                    <td onclick="openLedgerStatement('account', ${a.id})"><span class="ledger-type-badge">Account (${escapeHtml(a.type)})</span></td>
                    <td onclick="openLedgerStatement('account', ${a.id})" style="color:${bal < 0 ? 'var(--danger)' : 'var(--success)'}; font-weight:bold;">\u20B9${bal.toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>
                    <td><button onclick="event.stopPropagation(); deleteAccount(${a.id})" class="btn-danger" style="padding:4px 10px; font-size:0.75rem;">Delete</button></td>
                </tr>
            `);
        });

        openPanel('panelGroupLedgers');
    }

    // Delete a party from within the group view. Blocked if the party has
    // any transactions (protects the ledger's integrity).
    async function deletePartyFromGroup(partyId) {
        if (!isAdmin() && !hasPermission('deleteParty')) return alert("Only an admin, or a user with 'Delete a party' turned on, can delete a party.");
        const p = parties.find(x => x.id == partyId);
        if (!p) return;
        const hasTxns = transactions.some(t => t.partyId == partyId);
        if (hasTxns) return alert(`Cannot delete "${p.name}": there are transactions linked to this party. Delete those vouchers first.`);
        if (!(await confirmAsync(`Delete party "${p.name}"? This cannot be undone.`))) return;
        parties = parties.filter(x => x.id != partyId);
        localStorage.setItem('tally_mob_parties', JSON.stringify(parties));
        syncCloud();
        render();
        if (currentGroupLedgerId) viewGroupLedgers(currentGroupLedgerId);
    }

    let daybookRowOrder = [];

    // ================================================================
    // DEALER SCHEME
    //
    // Company-to-dealer discount scheme. Nothing is entered twice: a dealer
    // is an ordinary party, "taken" comes from that party's Sales vouchers,
    // and "paid" from that party's Receipt vouchers. The scheme discount is
    // worked out from each receipt's MONTH using the month table below, and
    // is shown only on the dealer statement — it never touches the books,
    // stock or GST. What the vouchers can't hold (returns, company-paid
    // adjustments, which parties are dealers, the month table) lives in
    // dealerEntries / dealerSchemes and syncs like the other masters.
    // ================================================================
    const DS_MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    let dsUI = { tab: 'dealers', pid: null, q: '' };

    const dsNum = v => { const x = parseFloat(v); return isNaN(x) ? 0 : x; };
    const dsR2 = v => Math.round((v + Number.EPSILON) * 100) / 100;
    const dsFmt = v => dsR2(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const dsMonthKey = d => String(d).slice(0, 7);
    const dsMonthLabel = k => DS_MON[+k.slice(5, 7) - 1] + '-' + k.slice(0, 4);
    const dsDmy = d => { const p = String(d).split('-'); return p.length === 3 ? `${p[2]}/${p[1]}/${p[0]}` : d; };
    const dsToday = () => { const d = new Date(); return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); };

    function dsScheme() {
        return dealerSchemes[0] || { id: 1, name: '', start: '', pct: 14, step: 1, months: 7, table: {} };
    }
    function dsSave() {
        localStorage.setItem('tally_mob_dealerschemes', JSON.stringify(dealerSchemes));
        localStorage.setItem('tally_mob_dealerentries', JSON.stringify(dealerEntries));
        syncCloud();
    }
    function dsSaveScheme(sc) {
        dealerSchemes = [sc];
        dsSave();
    }
    function dsGenTable(sc) {
        const t = {};
        if (!/^\d{4}-\d{2}$/.test(sc.start)) return t;
        let y = +sc.start.slice(0, 4), m = +sc.start.slice(5, 7);
        for (let i = 0; i < sc.months; i++) {
            t[y + '-' + ('0' + m).slice(-2)] = Math.max(0, dsR2(sc.pct - sc.step * i));
            m++; if (m > 12) { m = 1; y++; }
        }
        return t;
    }
    function dsDealers() {
        return dealerEntries.filter(e => e.kind === 'dealer')
            .map(e => parties.find(p => p.id == e.partyId))
            .filter(Boolean)
            .sort((a, b) => a.name.localeCompare(b.name));
    }

    // Everything for one dealer, from the vouchers plus the module's own entries.
    function dsCalc(pid) {
        const sc = dsScheme();
        const from = /^\d{4}-\d{2}$/.test(sc.start) ? sc.start + '-01' : '';
        const inSeason = d => !from || String(d) >= from;
        const groups = {}, ledger = [], pays = [], adjs = [], missing = new Set();
        let salesAmt = 0, invDiff = 0, paid = 0, schemeDisc = 0, adjAmt = 0;

        const row = (cat, itemId, name, uom, rate) => {
            groups[cat] = groups[cat] || {};
            return groups[cat][itemId + '|' + rate] = groups[cat][itemId + '|' + rate] ||
                { name, uom, taken: 0, ret: 0, rate };
        };
        const catOf = itemId => {
            const st = stockItems.find(s => s.id == itemId);
            const g = st && stockGroups.find(x => x.id == st.groupId);
            return g ? g.name : 'Other';
        };

        transactions.forEach(t => {
            if (t.partyId != pid || t.cancelled || !inSeason(t.date)) return;
            if (t.type === 'Sales') {
                if (t.inScheme === false) return;   // ticked off on the voucher: not part of the scheme
                let lines = 0;
                (t.items || []).forEach(it => {
                    const rate = it.inclRate || 0;
                    row(catOf(it.itemId), it.itemId, it.name, it.uom || '', rate).taken += (it.qty || 0);
                    lines += (it.qty || 0) * rate;
                });
                // grandTotal carries any invoice discount / round-off, so the
                // item rows can differ from it; track the gap to show it.
                invDiff += (t.grandTotal || 0) - lines;
                salesAmt += t.grandTotal || 0;
                ledger.push({ date: t.date, text: 'Invoice ' + (t.invNo || ''), debit: t.grandTotal || 0, credit: 0 });
            } else if (t.type === 'Receipt') {
                const mk = dsMonthKey(t.date);
                const known = Object.prototype.hasOwnProperty.call(sc.table, mk);
                const pct = known ? sc.table[mk] : 0;
                if (!known) missing.add(mk);
                const amount = t.grandTotal || 0, disc = amount * pct / 100;
                paid += amount; schemeDisc += disc;
                pays.push({ date: t.date, mk, month: dsMonthLabel(mk), pct, known, amount, disc });
                ledger.push({ date: t.date, text: 'Payment received' + (t.invNo ? ' (' + t.invNo + ')' : ''), debit: 0, credit: amount });
                if (disc) ledger.push({ date: t.date, text: `Scheme discount ${pct}% on ${dsFmt(amount)}`, debit: 0, credit: disc });
            }
        });

        dealerEntries.forEach(e => {
            if (e.dealerId != pid || !inSeason(e.date)) return;
            if (e.kind === 'return') {
                const st = stockItems.find(s => s.id == e.itemId);
                const amt = e.qty * e.rate;
                row(catOf(e.itemId), e.itemId, st ? st.name : 'Item', st ? st.uom : '', e.rate).ret += e.qty;
                salesAmt -= amt;
                ledger.push({ date: e.date, text: `Return: ${st ? st.name : 'Item'} (${e.qty} @ ${dsFmt(e.rate)})`, debit: 0, credit: amt, id: e.id });
            } else if (e.kind === 'adj') {
                adjAmt += e.amount; adjs.push(e);
                ledger.push({ date: e.date, text: e.label, debit: 0, credit: e.amount, id: e.id });
            }
        });

        ledger.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
        let run = 0;
        ledger.forEach(l => { run += l.debit - l.credit; l.bal = run; });
        const totalDisc = schemeDisc + adjAmt;
        return { groups, salesAmt, invDiff, paid, schemeDisc, adjAmt, adjs, pays, totalDisc,
                 net: salesAmt - paid - totalDisc, ledger, missing: [...missing].sort() };
    }

    // ---- views ----
    function dsTabs() {
        const tabs = [['dealers', 'Dealers'], ['statement', 'Statement'], ['summary', 'Summary'], ['scheme', 'Scheme setup']];
        document.getElementById('dsTabs').innerHTML = tabs.map(([k, label]) =>
            `<button type="button" onclick="dsGo('${k}')" style="width:auto; padding:9px 14px; font-size:0.8rem;${dsUI.tab === k ? '' : ' background:var(--bg-tint); color:var(--text-main); border:none;'}">${label}</button>`
        ).join('');
    }

    function dsViewDealers() {
        const q = dsUI.q.toLowerCase();
        const have = new Set(dsDealers().map(p => String(p.id)));
        const options = parties.filter(p => p.type !== 'Vendor' && !have.has(String(p.id)))
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(p => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('');
        const rows = dsDealers().filter(p => p.name.toLowerCase().includes(q)).map(p => `
            <tr>
                <td><a href="#" onclick="dsOpen(${p.id}); return false;">${escapeHtml(p.name)}</a></td>
                <td style="text-align:right;">${dsFmt(dsCalc(p.id).net)}</td>
                <td><button class="btn-danger" onclick="dsRemoveDealer(${p.id})" style="padding:4px 10px; font-size:0.75rem; width:auto;">Remove</button></td>
            </tr>`).join('');
        return `
            <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:flex-end; margin-bottom:14px;">
                <div style="flex:1; min-width:200px;"><label>Add a dealer (from your parties)</label>
                    <select id="dsAddParty"><option value="">Select party...</option>${options}</select></div>
                <button type="button" onclick="dsAddDealer()" style="width:auto; padding:9px 14px;">Add dealer</button>
            </div>
            <input type="text" placeholder="Search dealer" value="${escapeHtml(dsUI.q)}" oninput="dsSearch(this)" style="margin-bottom:10px;">
            <div class="table-responsive"><table>
                <thead><tr><th>Dealer</th><th style="text-align:right;">Net balance (&#8377;)</th><th></th></tr></thead>
                <tbody>${rows || '<tr><td colspan="3" style="text-align:center; color:var(--text-muted);">No dealers yet.</td></tr>'}</tbody>
            </table></div>
            <div style="font-size:0.75rem; color:var(--text-muted); margin-top:8px;">Dealers are your normal parties. Their Sales vouchers count as "taken" and their Receipt vouchers count as payments, from the scheme's first month onward.</div>`;
    }

    function dsViewScheme() {
        const sc = dsScheme();
        const rows = Object.keys(sc.table).sort().map(k => `
            <tr><td>${dsMonthLabel(k)}</td>
            <td><input type="number" step="any" min="0" data-dsslab="${k}" value="${sc.table[k]}" style="width:110px;"> %</td></tr>`).join('');
        return `
            <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:10px; align-items:end; margin-bottom:12px;">
                <div><label>Season / scheme name</label><input type="text" id="dsName" value="${escapeHtml(sc.name)}" placeholder="Kharif 2027"></div>
                <div><label>First month</label><input type="month" id="dsStart" value="${escapeHtml(sc.start)}"></div>
                <div><label>First-month %</label><input type="number" step="any" id="dsPct" value="${sc.pct}"></div>
                <div><label>Step down per month (%)</label><input type="number" step="any" id="dsStep" value="${sc.step}"></div>
                <div><label>Number of months</label><input type="number" id="dsMonths" value="${sc.months}"></div>
                <button type="button" onclick="dsGenerate()" style="width:auto; padding:9px 14px;">Generate month table</button>
            </div>
            <h4 style="margin:14px 0 6px;">Month-wise discount %</h4>
            <div style="font-size:0.75rem; color:var(--text-muted); margin-bottom:8px;">Each payment gets the % of the month it was received in. Edit a month if the company changes it, then save &mdash; payments already received in that month are recalculated. Months not listed get 0%.</div>
            <div class="table-responsive"><table>
                <thead><tr><th>Payment month</th><th>Discount</th></tr></thead>
                <tbody>${rows || '<tr><td colspan="2" style="text-align:center; color:var(--text-muted);">Generate the table above.</td></tr>'}</tbody>
            </table></div>
            <button type="button" onclick="dsSaveSlabs()" style="width:auto; padding:9px 14px; margin-top:8px;">Save month table</button>
            <div style="font-size:0.75rem; color:var(--text-muted); margin-top:8px;">Only vouchers dated on or after the first month are counted.</div>`;
    }

    function dsStmtDoc(pid) {
        const p = parties.find(x => x.id == pid), c = dsCalc(pid), sc = dsScheme();
        let h = `<div class="table-responsive" id="dsStmtDoc"><div style="font-weight:700; margin:10px 0 6px;">${escapeHtml(p.name)}${sc.name ? ' &mdash; ' + escapeHtml(sc.name) : ''}</div>`;
        // Category tables sit side by side on a wide screen and stack on a phone.
        h += '<div style="display:flex; flex-wrap:wrap; gap:12px; align-items:flex-start;">';
        Object.keys(c.groups).sort().forEach(cat => {
            const g = c.groups[cat], list = Object.values(g);
            const units = new Set(list.map(x => x.uom));
            const same = units.size === 1;
            let tq = 0, tr = 0, ta = 0;
            h += `<div style="flex:1 1 440px; min-width:0; overflow-x:auto;"><table style="margin:0;"><thead><tr><th colspan="7">${escapeHtml(cat)}</th></tr>
                <tr><th>Variety</th><th>Unit</th><th style="text-align:right;">Taken</th><th style="text-align:right;">Return</th><th style="text-align:right;">Balance</th><th style="text-align:right;">Rate</th><th style="text-align:right;">Amount</th></tr></thead><tbody>`;
            list.forEach(x => {
                const bal = x.taken - x.ret, amt = bal * x.rate;
                tq += x.taken; tr += x.ret; ta += amt;
                h += `<tr><td>${escapeHtml(x.name)}</td><td>${escapeHtml(x.uom)}</td><td style="text-align:right;">${dsR2(x.taken)}</td><td style="text-align:right;">${dsR2(x.ret)}</td><td style="text-align:right;">${dsR2(bal)}</td><td style="text-align:right;">${dsFmt(x.rate)}</td><td style="text-align:right;">${dsFmt(amt)}</td></tr>`;
            });
            h += `</tbody><tfoot><tr><th>Total</th><th></th><th style="text-align:right;">${same ? dsR2(tq) : ''}</th><th style="text-align:right;">${same ? dsR2(tr) : ''}</th><th style="text-align:right;">${same ? dsR2(tq - tr) : ''}</th><th></th><th style="text-align:right;">${dsFmt(ta)}</th></tr></tfoot></table></div>`;
        });
        h += '</div>';
        if (Math.abs(c.invDiff) > 0.005) {
            h += `<div style="font-size:0.8rem; margin:4px 0 10px;">Invoice-level discount / round-off / tax: <b>${dsFmt(c.invDiff)}</b></div>`;
        }
        // One row per scheme month (plus any other month a payment fell in),
        // with that month's payments and the discount on them.
        const byMonth = {};
        c.pays.forEach(x => { const m = byMonth[x.mk] = byMonth[x.mk] || { amount: 0, disc: 0, pct: x.pct, known: x.known }; m.amount += x.amount; m.disc += x.disc; });
        Object.keys(sc.table).forEach(k => { if (!byMonth[k]) byMonth[k] = { amount: 0, disc: 0, pct: sc.table[k], known: true }; });
        h += `<table><thead><tr><th colspan="4">Payment details</th></tr><tr><th>Month</th><th style="text-align:right;">Disc %</th><th style="text-align:right;">Amount</th><th style="text-align:right;">Discount</th></tr></thead><tbody>`;
        Object.keys(byMonth).sort().forEach(k => {
            const m = byMonth[k];
            h += `<tr><td>${dsMonthLabel(k)}</td><td style="text-align:right;">${m.known ? m.pct : '&mdash;'}</td><td style="text-align:right;">${dsFmt(m.amount)}</td><td style="text-align:right;">${dsFmt(m.disc)}</td></tr>`;
        });
        c.adjs.forEach(x => {
            h += `<tr><td colspan="3">${escapeHtml(x.label)} (${dsDmy(x.date)})</td><td style="text-align:right;">${dsFmt(x.amount)}</td></tr>`;
        });
        h += `</tbody><tfoot><tr><th colspan="2">Total</th><th style="text-align:right;">${dsFmt(c.paid)}</th><th style="text-align:right;">${dsFmt(c.totalDisc)}</th></tr></tfoot></table>`;
        if (c.missing.length) {
            h += `<div style="font-size:0.75rem; color:var(--danger); margin-bottom:8px;">No scheme % set for ${c.missing.map(dsMonthLabel).join(', ')} &mdash; those payments got 0% discount.</div>`;
        }
        h += `<table><tbody>
            <tr><td>Total sales</td><td style="text-align:right;">${dsFmt(c.salesAmt)}</td></tr>
            <tr><td>Total payments</td><td style="text-align:right;">${dsFmt(c.paid)}</td></tr>
            <tr><td>Total discount (scheme ${dsFmt(c.schemeDisc)} + company-paid ${dsFmt(c.adjAmt)})</td><td style="text-align:right;">${dsFmt(c.totalDisc)}</td></tr>
            </tbody><tfoot><tr><th>Net balance (dealer owes)</th><th style="text-align:right;">${dsFmt(c.net)}</th></tr></tfoot></table></div>`;
        return h;
    }

    function dsViewStatement() {
        const list = dsDealers();
        if (!list.length) return '<div style="color:var(--text-muted);">Add a dealer first.</div>';
        if (!list.some(p => p.id == dsUI.pid)) dsUI.pid = list[0].id;
        const c = dsCalc(dsUI.pid);
        const opts = list.map(p => `<option value="${p.id}"${p.id == dsUI.pid ? ' selected' : ''}>${escapeHtml(p.name)}</option>`).join('');
        const itemOpts = [...stockItems].sort((a, b) => a.name.localeCompare(b.name))
            .map(s => `<option value="${s.id}">${escapeHtml(s.name)}${s.uom ? ' (' + escapeHtml(s.uom) + ')' : ''}</option>`).join('');
        const led = c.ledger.map(l => `
            <tr><td>${dsDmy(l.date)}</td><td>${escapeHtml(l.text)}</td>
            <td style="text-align:right;">${l.debit ? dsFmt(l.debit) : ''}</td><td style="text-align:right;">${l.credit ? dsFmt(l.credit) : ''}</td>
            <td style="text-align:right;">${dsFmt(l.bal)}</td>
            <td class="no-print">${l.id ? `<button class="btn-danger" onclick="dsDeleteEntry(${l.id})" style="padding:4px 10px; font-size:0.75rem; width:auto;">Delete</button>` : ''}</td></tr>`).join('');
        const f = 'display:flex; gap:8px; flex-wrap:wrap; align-items:flex-end;';
        return `
            <div style="${f} margin-bottom:12px;">
                <button type="button" onclick="dsStep(-1)" style="width:auto; padding:9px 14px; background:var(--bg-tint); color:var(--text-main); border:none;">&laquo; Prev</button>
                <div style="flex:1; min-width:160px;"><select id="dsDealerSel" onchange="dsPick(this.value)">${opts}</select></div>
                <button type="button" onclick="dsStep(1)" style="width:auto; padding:9px 14px; background:var(--bg-tint); color:var(--text-main); border:none;">Next &raquo;</button>
                <button type="button" onclick="dsPrintStatement()" class="btn-success" style="width:auto; padding:9px 14px;">Save as PDF</button>
            </div>
            <details style="margin-bottom:8px;"><summary style="cursor:pointer; font-weight:600;">Add sales return</summary>
                <div style="${f} margin-top:8px;">
                    <div><label>Date</label><input type="date" id="dsRetDate" value="${dsToday()}"></div>
                    <div style="flex:1; min-width:150px;"><label>Item</label><select id="dsRetItem" onchange="dsRetItemChange()">${itemOpts}</select></div>
                    <div><label>Return qty</label><input type="number" step="any" min="0" id="dsRetQty"></div>
                    <div><label>Rate</label><input type="number" step="any" min="0" id="dsRetRate"></div>
                    <button type="button" onclick="dsAddReturn()" style="width:auto; padding:9px 14px;">Add</button>
                </div>
                <div style="font-size:0.72rem; color:var(--text-muted); margin-top:6px;">Returns reduce this dealer's scheme sales only. They don't change stock or the party ledger &mdash; pass a credit note / journal for that separately.</div>
            </details>
            <details style="margin-bottom:12px;"><summary style="cursor:pointer; font-weight:600;">Add company-paid adjustment (e.g. transportation)</summary>
                <div style="${f} margin-top:8px;">
                    <div><label>Date</label><input type="date" id="dsAdjDate" value="${dsToday()}"></div>
                    <div style="flex:1; min-width:150px;"><label>Description</label><input type="text" id="dsAdjLabel" value="Transportation"></div>
                    <div><label>Amount</label><input type="number" step="any" min="0" id="dsAdjAmt"></div>
                    <button type="button" onclick="dsAddAdj()" style="width:auto; padding:9px 14px;">Add</button>
                </div>
            </details>
            ${dsStmtDoc(dsUI.pid)}
            <h4 style="margin:14px 0 6px;">Ledger</h4>
            <div class="table-responsive" id="dsLedgerWrap"><table>
                <thead><tr><th>Date</th><th>Particulars</th><th style="text-align:right;">Debit</th><th style="text-align:right;">Credit</th><th style="text-align:right;">Balance</th><th class="no-print"></th></tr></thead>
                <tbody>${led || '<tr><td colspan="6" style="text-align:center; color:var(--text-muted);">No entries yet.</td></tr>'}</tbody>
            </table></div>`;
    }

    function dsViewSummary() {
        let ts = 0, tp = 0, td = 0, tn = 0;
        const rows = dsDealers().map(p => {
            const c = dsCalc(p.id); ts += c.salesAmt; tp += c.paid; td += c.totalDisc; tn += c.net;
            return `<tr><td><a href="#" onclick="dsOpen(${p.id}); return false;">${escapeHtml(p.name)}</a></td>
                <td style="text-align:right;">${dsFmt(c.salesAmt)}</td><td style="text-align:right;">${dsFmt(c.paid)}</td>
                <td style="text-align:right;">${dsFmt(c.totalDisc)}</td><td style="text-align:right;">${dsFmt(c.net)}</td></tr>`;
        }).join('');
        return `
            <div style="display:flex; justify-content:flex-end; margin-bottom:10px;">
                <button type="button" onclick="printTablePdf('dsSummaryWrap','Dealer Scheme Summary')" class="btn-success" style="width:auto; padding:9px 14px;">Save as PDF</button>
            </div>
            <div class="table-responsive" id="dsSummaryWrap"><table>
                <thead><tr><th>Dealer</th><th style="text-align:right;">Sales</th><th style="text-align:right;">Paid</th><th style="text-align:right;">Discount</th><th style="text-align:right;">Net balance</th></tr></thead>
                <tbody>${rows || '<tr><td colspan="5" style="text-align:center; color:var(--text-muted);">No dealers yet.</td></tr>'}</tbody>
                <tfoot><tr><th>Total</th><th style="text-align:right;">${dsFmt(ts)}</th><th style="text-align:right;">${dsFmt(tp)}</th><th style="text-align:right;">${dsFmt(td)}</th><th style="text-align:right;">${dsFmt(tn)}</th></tr></tfoot>
            </table></div>`;
    }

    function dsRender() {
        const body = document.getElementById('dsBody');
        if (!body) return;
        dsTabs();
        body.innerHTML = { dealers: dsViewDealers, statement: dsViewStatement, summary: dsViewSummary, scheme: dsViewScheme }[dsUI.tab]();
    }

    // ---- actions ----
    function dsGo(tab) { dsUI.tab = tab; dsRender(); }
    function dsOpen(pid) { dsUI.pid = pid; dsGo('statement'); }
    function dsPick(v) { dsUI.pid = v; dsRender(); }
    function dsStep(dir) {
        const ids = dsDealers().map(p => p.id), i = ids.findIndex(x => x == dsUI.pid);
        if (!ids.length) return;
        dsUI.pid = ids[(i + dir + ids.length) % ids.length]; dsRender();
    }
    function dsSearch(el) {
        dsUI.q = el.value; const pos = el.selectionStart;
        dsRender();
        const n = document.querySelector('#dsBody input[type="text"]');
        if (n) { n.focus(); n.setSelectionRange(pos, pos); }
    }
    function dsAddDealer() {
        const v = document.getElementById('dsAddParty').value;
        if (!v) return alert('Select a party first.');
        dealerEntries.push({ id: newId(dealerEntries), kind: 'dealer', partyId: Number(v) });
        dsSave(); dsRender();
    }
    async function dsRemoveDealer(pid) {
        const own = dealerEntries.filter(e => e.dealerId == pid).length;
        const p = parties.find(x => x.id == pid);
        const msg = `Remove ${p ? p.name : 'this dealer'} from the scheme?` +
            (own ? ` Their ${own} return/adjustment entr${own === 1 ? 'y' : 'ies'} will be deleted too.` : '') +
            ' Vouchers are not affected.';
        if (!(await confirmAsync(msg, { danger: true, okText: 'Remove' }))) return;
        dealerEntries = dealerEntries.filter(e => !(e.kind === 'dealer' && e.partyId == pid) && e.dealerId != pid);
        dsSave(); dsRender();
    }
    function dsRetItemChange() {
        const id = document.getElementById('dsRetItem').value;
        // Offer the rate this dealer was last sold the item at, else the master rate.
        let rate = '';
        transactions.forEach(t => {
            if (t.type === 'Sales' && !t.cancelled && t.partyId == dsUI.pid) (t.items || []).forEach(it => { if (it.itemId == id) rate = it.inclRate; });
        });
        if (rate === '') { const s = stockItems.find(x => x.id == id); rate = s ? s.rate : ''; }
        document.getElementById('dsRetRate').value = rate;
    }
    function dsAddReturn() {
        const date = document.getElementById('dsRetDate').value;
        const itemId = document.getElementById('dsRetItem').value;
        const qty = dsNum(document.getElementById('dsRetQty').value);
        const rate = dsNum(document.getElementById('dsRetRate').value);
        if (!date || !itemId) return alert('Choose a date and an item.');
        if (qty <= 0) return alert('Enter a return quantity.');
        dealerEntries.push({ id: newId(dealerEntries), kind: 'return', dealerId: Number(dsUI.pid), date, itemId: Number(itemId), qty, rate });
        dsSave(); dsRender();
    }
    function dsAddAdj() {
        const date = document.getElementById('dsAdjDate').value;
        const label = document.getElementById('dsAdjLabel').value.trim() || 'Adjustment';
        const amount = dsNum(document.getElementById('dsAdjAmt').value);
        if (!date) return alert('Choose a date.');
        if (amount <= 0) return alert('Enter an amount.');
        dealerEntries.push({ id: newId(dealerEntries), kind: 'adj', dealerId: Number(dsUI.pid), date, label, amount });
        dsSave(); dsRender();
    }
    async function dsDeleteEntry(id) {
        if (!(await confirmAsync('Delete this entry?', { danger: true, okText: 'Delete' }))) return;
        dealerEntries = dealerEntries.filter(e => e.id != id);
        dsSave(); dsRender();
    }
    async function dsGenerate() {
        const sc = Object.assign({}, dsScheme());
        sc.name = document.getElementById('dsName').value.trim();
        sc.start = document.getElementById('dsStart').value;
        sc.pct = dsNum(document.getElementById('dsPct').value);
        sc.step = dsNum(document.getElementById('dsStep').value);
        sc.months = Math.max(1, Math.min(24, parseInt(document.getElementById('dsMonths').value, 10) || 1));
        if (!/^\d{4}-\d{2}$/.test(sc.start)) return alert('Choose the first month.');
        if (Object.keys(dsScheme().table).length &&
            !(await confirmAsync('This replaces the current month table, including any months you edited. Continue?', { okText: 'Replace' }))) return;
        sc.table = dsGenTable(sc);
        dsSaveScheme(sc); dsRender();
    }
    function dsSaveSlabs() {
        const sc = Object.assign({}, dsScheme());
        sc.table = Object.assign({}, sc.table);
        document.querySelectorAll('[data-dsslab]').forEach(el => { sc.table[el.getAttribute('data-dsslab')] = Math.max(0, dsNum(el.value)); });
        dsSaveScheme(sc); dsRender();
        alert('Month table saved.');
    }
    async function dsPrintStatement() {
        const p = parties.find(x => x.id == dsUI.pid);
        if (!p) return;
        const c = dsCalc(p.id);
        await printTablePdf('dsLedgerWrap', 'Dealer Statement - ' + p.name, { appendRows: [
            ['', 'Total sales', '', '', dsFmt(c.salesAmt)],
            ['', 'Total payments', '', '', dsFmt(c.paid)],
            ['', `Total discount (scheme ${dsFmt(c.schemeDisc)} + company-paid ${dsFmt(c.adjAmt)})`, '', '', dsFmt(c.totalDisc)],
            ['', 'Net balance (dealer owes)', '', '', dsFmt(c.net)]
        ] });
    }

    function render() {  
        recalcStockFromLedger(); // keep "In Stock" mathematically tied to Purchased/Sold on every redraw — see definition above
        populateGroupDropdowns();
        // Group tables are only visible inside their own panels, so rebuilding
        // them on every voucher post was work nobody could see — and they're
        // row-heavy, which is what made posting feel sluggish. They're rebuilt
        // when their panel opens instead.
        const groupPanelOpen = ['panelStockGroup', 'panelLedgerGroup', 'panelGroupStock']
            .some(id => { const el = document.getElementById(id); return el && el.classList.contains('active'); });
        if (groupPanelOpen) renderGroupTables();
        populateCustomVoucherTypeOptions();

        const vPartyHidden = document.getElementById('vParty');  
        const prevParty = vPartyHidden.value;

        // Restore the voucher-entry party search box's selection (if that
        // party still exists) after this re-render, since it's a text
        // input now instead of a <select> with options.
        const stillExists = parties.find(p => p.id == prevParty);
        if (stillExists) {
            document.getElementById('vPartySearch').value = stillExists.name;
            vPartyHidden.value = stillExists.id;
        } else {
            document.getElementById('vPartySearch').value = '';
            vPartyHidden.value = '';
        }
        const vPartyClearBtnEl = document.getElementById('vPartyClearBtn');
        if (vPartyClearBtnEl) vPartyClearBtnEl.style.display = document.getElementById('vPartySearch').value ? 'block' : 'none';
  
        const vItemHidden = document.getElementById('vItem');
        const prevItem = vItemHidden.value;

        // Restore the voucher-entry item search box's selection (if that
        // item still exists) after this re-render, for the same reason
        // as the party search box above.
        const itemStillExists = stockItems.find(s => s.id == prevItem);
        if (itemStillExists) {
            document.getElementById('vItemSearch').value = itemStillExists.name;
            vItemHidden.value = itemStillExists.id;
        } else {
            document.getElementById('vItemSearch').value = '';
            vItemHidden.value = '';
        }

        // Accounts table + dropdown
        const acctBody = document.getElementById('accountsBody');
        acctBody.innerHTML = '';
        if (accounts.length === 0) {
            acctBody.innerHTML = '<tr><td colspan="6" style="text-align:center; color:var(--text-muted);">No accounts yet. Create Cash / Bank / Capital above.</td></tr>';
        }
        accounts.forEach(a => {
            const bal = accountBalance(a.id);
            acctBody.insertAdjacentHTML('beforeend', `
                <tr>
                    <td><strong>${escapeHtml(a.name)}</strong></td>
                    <td>${escapeHtml(a.type)}</td>
                    <td><span class="group-badge${a.groupId ? '' : ' muted'}">${escapeHtml(getLedgerGroupName(a.groupId))}</span></td>
                    <td>\u20B9${(a.opening || 0).toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>
                    <td style="color:${bal < 0 ? 'var(--danger)' : 'var(--success)'}; font-weight:bold;">\u20B9${bal.toLocaleString('en-IN', {minimumFractionDigits: 2})}</td>
                    <td style="display:flex; gap:6px;">
                        <button onclick="editAccount(${a.id})" style="padding:4px 10px; font-size:0.75rem; width:auto;">Edit</button>
                        <button onclick="deleteAccount(${a.id})" class="btn-danger" style="padding:4px 10px; font-size:0.75rem;">Delete</button>
                    </td>
                </tr>
            `);
        });
        if (document.getElementById('paymentPanel').style.display === 'block') {
            populateAccountDropdown();
            populateRefInvoices();
        }
  
        // Likewise: only redraw the (potentially long) stock table when its
        // panel is actually on screen.
        const stockPanel = document.getElementById('panelStock');
        if (stockPanel && stockPanel.classList.contains('active')) renderStockSummary();

        const lBody = document.getElementById('ledgerBody');  
        // The Daybook lists EVERY voucher and was rebuilt on every render()
        // — after each save, delete and navigation — even when its panel was
        // closed and nobody could see it. On a few thousand vouchers that
        // was the bulk of the app's sluggishness. Same treatment the group
        // tables already had: rebuild it when its own panel is open, and
        // when it opens (see openPanel).
        const daybookPanel = document.getElementById('panelDaybook');
        const daybookVisible = daybookPanel && daybookPanel.classList.contains('active');
        lBody.innerHTML = '';
        daybookRowOrder = [];
        // Paginated like every other report. It was rendering EVERY voucher
        // in one go — nearly a second on a couple of thousand — which made
        // opening it, and anything that triggered a redraw while it was
        // open, feel stuck. "Save as PDF" still expands to all rows.
        const daybookAll = daybookVisible
            ? sortByDate(transactions, 'daybook').filter(t => !(t.optional || t.deliveryNote || t.conversion))
            : [];
        const daybookPage = daybookVisible ? paginateRows('daybook', daybookAll) : [];
        daybookPage.forEach(t => {  
            if (t.optional || t.deliveryNote || t.conversion) return; // shown in their own tiles instead
            const isCash = (t.type === 'Payment' || t.type === 'Receipt');
            const isJournalTxn = (t.type === 'Journal');
            const noPartyCustom = isCustomNoPartyType(t.type);
            const typeLabel = noPartyCustom ? escapeHtml(t.customVoucherTypeName || 'Custom') : escapeHtml(t.type);
            const detailCol = isJournalTxn
                ? `Dr ${escapeHtml(t.journalDebit ? t.journalDebit.name : 'Unknown')} &rarr; Cr ${escapeHtml(t.journalCredit ? t.journalCredit.name : 'Unknown')}`
                : noPartyCustom
                ? (t.subLedger ? escapeHtml(t.subLedger) + ' | ' : '') + escapeHtml(t.accountName || 'Cash')
                : isCash ? (escapeHtml(t.accountName || 'Cash') + (t.refInvoiceNo ? ' &rarr; ' + escapeHtml(t.refInvoiceNo) : '')) : `${t.items ? t.items.length : 1} item(s)`;
            const narrationHint = t.narration ? `<div style="font-size:0.7rem; color:var(--text-muted); font-style:italic; margin-top:2px;">${escapeHtml(t.narration)}</div>` : '';
            // Only genuine invoice-style vouchers (Sales/Purchase/RawPurchase/
            // custom party types) have a real printable invoice — Journal,
            // Payment/Receipt, and no-party custom types (e.g. Expense) don't
            // go through printInvoice's normal item-based layout, so they're
            // left out of batch-print selection here (same reasoning as
            // Processed Report being skipped entirely).
            const isSelectable = !isCash && !isJournalTxn && !noPartyCustom;
            const actionBtn = (isCash || noPartyCustom || isJournalTxn) ? '' : `<button onclick="printInvoice(${t.id})" class="btn-success" style="padding:4px 10px; font-size:0.75rem;">Invoice</button>`;
            const partyCol = (noPartyCustom || isJournalTxn)
                ? '<span style="color:var(--text-muted);">&mdash;</span>'
                : `<span style="color:var(--accent); text-decoration:underline; cursor:pointer;" onclick="openPartyLedgerFromReport(${t.partyId})" title="Open party ledger">${escapeHtml(t.partyName)}</span>`;
            if (isSelectable) daybookRowOrder.push(t.id);
            const checkboxCell = isSelectable
                ? `<input type="checkbox" data-select-key="daybook" data-select-id="${t.id}" onchange="toggleRowSelection('daybook', ${t.id}, this.checked)">`
                : '';
            lBody.insertAdjacentHTML('beforeend', `  
                <tr>  
                    <td class="no-print" data-select-col="daybook" style="display:none;">${checkboxCell}</td>
                    <td>${t.date}</td>  
                    <td><strong>${typeLabel}</strong></td>  
                    <td>${partyCol}</td>  
                    <td>${detailCol}${narrationHint}</td>  
                    <td>\u20B9${money(t.grandTotal)}</td>  
                    <td style="display:flex; gap:6px;">
                        ${actionBtn}
                        <button onclick="deleteTransaction(${t.id})" class="btn-danger" style="padding:4px 10px; font-size:0.75rem;">Delete</button>
                    </td>  
                </tr>  
            `);  
        });  

        if (daybookVisible) {
            renderPaginationControls('daybook', daybookAll.length, render);
        }

        let salesSum = 0, purSum = 0, outputGst = 0, inputGst = 0;
        transactions.forEach(t => {
            if (t.type === 'Sales') {
                salesSum += t.taxable;
                outputGst += t.totalTax;
            } else if (t.type === 'Purchase') {
                purSum += t.taxable;
                inputGst += t.totalTax;
            }
        });

        // Pending receivable / payable, computed per party so overpayments
        // on one party never cancel another party's dues.
        let totalReceivable = 0, totalPayable = 0;
        parties.forEach(p => {
            const pTx = transactions.filter(t => t.partyId == p.id);
            const sales = pTx.filter(t => t.type === 'Sales').reduce((a, c) => a + c.grandTotal, 0);
            const receipts = pTx.filter(t => t.type === 'Receipt').reduce((a, c) => a + c.grandTotal, 0);
            const purchases = pTx.filter(t => t.type === 'Purchase' || t.type === 'RawPurchase').reduce((a, c) => a + c.grandTotal, 0);
            const payments = pTx.filter(t => t.type === 'Payment').reduce((a, c) => a + c.grandTotal, 0);

            const owedToUs = sales - receipts;      // customer still owes us
            const weOwe = purchases - payments;     // we still owe vendor
            if (owedToUs > 0) totalReceivable += owedToUs;
            if (weOwe > 0) totalPayable += weOwe;
        });

        document.getElementById('statReceivable').innerText = `\u20B9${totalReceivable.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
        document.getElementById('statPayable').innerText = `\u20B9${totalPayable.toLocaleString('en-IN', {minimumFractionDigits: 2})}`;
        renderRecentTransactions();
        // Net GST Liability is now shown only in Reports > GST Liability
        // (see panelGstLiability / renderGstLiability), not on the
        // dashboard, so there's no #statGst element to write to any more.

        // Keep the Conversion screen's raw/processed item lists (and stock
        // availability note) in sync if it happens to be open — stock can
        // change from any voucher, including a Raw Purchase posted elsewhere.
        const convPanel = document.getElementById('panelConversion');
        if (convPanel && convPanel.classList.contains('active')) {
            populateConversionDropdowns();
        }
        const rawPanel = document.getElementById('panelRawPurchase');
        if (rawPanel && rawPanel.classList.contains('active')) {
            populateRawPurchaseDropdowns();
        }

        // Every other report/list panel — these used to go stale after an
        // edit or delete until the person backed out and reopened them
        // (which calls these same functions via openPanel). render() is
        // called from nearly every save/delete path, so refreshing
        // whichever one of these is actually on screen here fixes it
        // everywhere at once instead of hand-listing it per save/delete.
        const isActive = id => { const el = document.getElementById(id); return el && el.classList.contains('active'); };
        if (isActive('panelDealerScheme')) dsRender();
        if (isActive('panelPayments')) renderCashList('Payment');
        if (isActive('panelReceipts')) renderCashList('Receipt');
        if (isActive('panelOptional')) renderOptional();
        if (isActive('panelSubLedgerReport')) renderSubLedgerReport();
        if (isActive('panelPendingReceivable')) renderPendingReceivable();
        if (isActive('panelPendingPayable')) renderPendingPayable();
        if (isActive('panelSalesStatement')) renderSalesStatement();
        if (isActive('panelPurchaseReport')) renderPurchaseReport();
        if (isActive('panelGstLiability')) renderGstLiability();
        if (isActive('panelGstItemWise')) onGiwFilterChange();
        if (isActive('panelDeliveryNotes')) renderDeliveryNotes();
        if (isActive('panelCashReport')) renderCashReport();
        if (isActive('panelVoucherTypes')) renderVoucherTypes();
        if (isActive('panelAlterVoucher')) renderAlterVoucherSearch();
        if (isActive('panelProcessedReport')) renderProcessedReport();
        if (isActive('panelRawPurchaseReport')) renderRawPurchaseReport();
        if (isActive('panelTrialBalance')) renderTrialBalance();
        if (isActive('panelInvoiceGapCheck')) renderInvoiceGapCheck();
        if (isActive('panelCustomVoucherList')) renderCustomVoucherList();
        if (isActive('panelAuditTrail')) renderAuditTrail();
        if (isActive('panelInvoices')) { onInvoicePeriodChange(); setInvoiceFilter(invoiceFilter); }
        if (isActive('panelStockItemView') && currentStockItemViewId) viewStockItem(currentStockItemViewId);
        if (isActive('panelCategoryDetail') && currentCategoryDetail) openCategoryDetail(currentCategoryDetail);
        if (isActive('panelLedger') && document.getElementById('ledgerPrintArea').style.display === 'block' && lastLedger) {
            openLedgerStatement(lastLedger.kind, lastLedger.id);
        }
    }
  
    render();  



/* =========================================================
   SARVADHARANI SEEDS — Feature extras (loaded AFTER app.js)
   Adds: e-Way Bill JSON, Weekly backup (JSON + Excel),
         PWA install prompt, Print alignment templates.
   Does NOT touch Firebase or any existing app function.
========================================================= */
(function () {
    'use strict';

    // ---- Company defaults (used by e-Way bill) ----
    // addr1 is shared with the Settings > Company Address field (see
    // COMPANY_ADDRESS_KEY in the main app script) so there's one true
    // source for the business address rather than two that can drift
    // apart. Falls back to the original placeholder only if Settings
    // has never been used to set a real address yet.
    const COMPANY = {
        gstin: '21AFGFS0227N1Z2',
        name: 'Sarvadharani seeds',
        stateCode: 21, // from GSTIN prefix
        addr1: localStorage.getItem('sarva_company_address') || 'Sarvadharani Seeds Office',
        pincode: 495001,
        place: 'Bilaspur'
    };

    // ==============================================================
    // 1) PRINT ALIGNMENT TEMPLATES (A4 / A5 / 80mm / 58mm thermal)
    // ==============================================================
    const PAPER_SIZES = {
        'a4':   { label: 'A4 (Standard)',   size: 'A4',        margin: '12mm' },
        'a5':   { label: 'A5 (Half sheet)', size: 'A5',        margin: '8mm'  },
        '80mm': { label: 'Thermal 80 mm',   size: '80mm auto', margin: '3mm'  },
        '58mm': { label: 'Thermal 58 mm',   size: '58mm auto', margin: '2mm'  }
    };
    const PAPER_KEY = 'ss_paperSize';

    function getPaperSize() {
        return localStorage.getItem(PAPER_KEY) || 'a4';
    }
    function setPaperSize(k) {
        if (!PAPER_SIZES[k]) return;
        localStorage.setItem(PAPER_KEY, k);
        document.querySelectorAll('.paperSizeSelect').forEach(s => (s.value = k));
        // Update body class for live preview
        Object.keys(PAPER_SIZES).forEach(x => document.body.classList.remove('paper-' + x));
        document.body.classList.add('paper-' + k);
        if (window.showSyncToast) window.showSyncToast('ok', `Print size: ${PAPER_SIZES[k].label}`);
    }
    window.setPaperSize = setPaperSize;

    function injectPageStyle() {
        const k = getPaperSize();
        const cfg = PAPER_SIZES[k];
        let el = document.getElementById('paperSizeStyle');
        if (!el) {
            el = document.createElement('style');
            el.id = 'paperSizeStyle';
            document.head.appendChild(el);
        }
        el.textContent = `@media print { @page { size: ${cfg.size}; margin: ${cfg.margin}; } }`;
        Object.keys(PAPER_SIZES).forEach(x => document.body.classList.remove('paper-' + x));
        document.body.classList.add('paper-' + k);
    }

    // Monkey-patch existing print functions to inject page-size before print
    const _origPrintInvoiceDoc = window.printInvoiceDoc;
    if (typeof _origPrintInvoiceDoc === 'function') {
        window.printInvoiceDoc = function () {
            injectPageStyle();
            return _origPrintInvoiceDoc.apply(this, arguments);
        };
    }
    const _origPrintLedger = window.printLedger;
    if (typeof _origPrintLedger === 'function') {
        window.printLedger = function () {
            injectPageStyle();
            return _origPrintLedger.apply(this, arguments);
        };
    }
    const _origPrintRegion = window.printRegion;
    if (typeof _origPrintRegion === 'function') {
        window.printRegion = function () {
            injectPageStyle();
            return _origPrintRegion.apply(this, arguments);
        };
    }

    // ==============================================================
    // 2) WEEKLY BACKUP (JSON + Excel via SheetJS)
    // ==============================================================
    const BACKUP_KEY = 'ss_lastBackupAt';

    function readLS(key, fallback) {
        try {
            const raw = localStorage.getItem(key);
            if (raw == null) return fallback;
            const val = JSON.parse(raw);
            return val == null ? fallback : val;
        } catch (e) { return fallback; }
    }

    function appState() {
        // Prefer live IIFE globals if the host page attaches them; otherwise
        // fall back to the localStorage keys the app already persists on every
        // save. This makes the extras robust regardless of scoping.
        return {
            parties:            (window.parties            !== undefined) ? window.parties            : readLS('tally_mob_parties',      []),
            stockItems:         (window.stockItems         !== undefined) ? window.stockItems         : readLS('tally_mob_stock',        []),
            transactions:       (window.transactions       !== undefined) ? window.transactions       : readLS('tally_mob_db',           []),
            accounts:           (window.accounts           !== undefined) ? window.accounts           : readLS('tally_mob_accounts',     []),
            stockGroups:        (window.stockGroups        !== undefined) ? window.stockGroups        : readLS('tally_mob_stockgroups',  []),
            ledgerGroups:       (window.ledgerGroups       !== undefined) ? window.ledgerGroups       : readLS('tally_mob_ledgergroups', []),
            refCounter:         (window.refCounter         !== undefined) ? window.refCounter         : readLS('tally_mob_refcounter',   {}),
            subLedgers:         (window.subLedgers         !== undefined) ? window.subLedgers         : readLS('tally_mob_subledgers',   []),
            customVoucherTypes: (window.customVoucherTypes !== undefined) ? window.customVoucherTypes : readLS('tally_mob_vouchertypes', [])
        };
    }

    function collectAppData() {
        const s = appState();
        return {
            _meta: {
                app: 'sarvadharani-seeds',
                exportedAt: new Date().toISOString(),
                schemaVersion: 1,
                companyGstin: COMPANY.gstin
            },
            parties: s.parties,
            stockItems: s.stockItems,
            transactions: s.transactions,
            accounts: s.accounts,
            stockGroups: s.stockGroups,
            ledgerGroups: s.ledgerGroups,
            refCounter: s.refCounter,
            subLedgers: s.subLedgers,
            customVoucherTypes: s.customVoucherTypes
        };
    }

    function downloadBlob(blob, filename) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = filename;
        document.body.appendChild(a); a.click();
        setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 300);
    }

    function backupJSON() {
        const data = collectAppData();
        const stamp = new Date().toISOString().slice(0, 10);
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        downloadBlob(blob, `sarvadharani-backup-${stamp}.json`);
        markBackupDone('json');
    }
    window.backupJSON = backupJSON;

    function ensureSheetJS() {
        return new Promise((resolve, reject) => {
            if (window.XLSX) return resolve(window.XLSX);
            const s = document.createElement('script');
            s.src = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js';
            s.onload = () => resolve(window.XLSX);
            s.onerror = () => reject(new Error('Could not load SheetJS'));
            document.head.appendChild(s);
        });
    }

    async function backupExcel() {
        try {
            const XLSX = await ensureSheetJS();
            const data = collectAppData();
            const wb = XLSX.utils.book_new();

            const partiesFlat = (data.parties || []).map(p => ({
                Name: p.name, Type: p.type, Phone: p.phone, GSTIN: p.gstin,
                Address: p.address, LedgerGroupId: p.groupId,
                Opening: p.opening || 0, Opening_As_Of: p.openingAsOf || ''
            }));
            const itemsFlat = (data.stockItems || []).map(s => ({
                Name: s.name, HSN: s.hsn, UOM: s.uom, GST_Rate: s.gstRate,
                Rate: s.rate, Current_Qty: s.qty, Opening_Qty: s.openingQty || 0,
                Opening_As_Of: s.openingAsOf || '', StockGroupId: s.groupId
            }));
            const acctFlat = (data.accounts || []).map(a => ({
                Name: a.name, Type: a.type, LedgerGroupId: a.groupId,
                Opening: a.opening, Opening_As_Of: a.openingAsOf || ''
            }));
            const txnFlat = (data.transactions || []).map(t => ({
                Date: t.date, Type: t.type, Voucher_No: t.invNo, Party_Id: t.partyId,
                Grand_Total: t.grandTotal, Tax_Total: t.totalTax, Tax_Type: t.taxType,
                Narration: t.narration, Item_Lines: (t.items || []).length,
                Ref_Invoice: t.againstInvoiceId || '', Account_Id: t.accountId || '',
                Amount: t.amount || '', Vehicle_No: t.vehicleNo || '',
                Driver_Name: t.driverName || ''
            }));
            const linesFlat = [];
            (data.transactions || []).forEach(t => (t.items || []).forEach(it => {
                linesFlat.push({
                    Date: t.date, Voucher_No: t.invNo, Type: t.type,
                    Item_Id: it.itemId, Qty: it.qty, Incl_Rate: it.inclRate,
                    GST_Rate: it.gstRate, Taxable: it.taxable, Tax: it.taxAmount, Total: it.lineTotal
                });
            }));

            XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(partiesFlat), 'Parties');
            XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(itemsFlat), 'Stock Items');
            XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(acctFlat), 'Accounts');
            XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(txnFlat), 'Vouchers');
            XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(linesFlat), 'Voucher Lines');
            XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(data.stockGroups || []), 'Stock Groups');
            XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(data.ledgerGroups || []), 'Ledger Groups');

            const stamp = new Date().toISOString().slice(0, 10);
            XLSX.writeFile(wb, `sarvadharani-backup-${stamp}.xlsx`);
            markBackupDone('excel');
        } catch (e) {
            alert('Excel backup failed: ' + e.message);
        }
    }
    window.backupExcel = backupExcel;

    function markBackupDone(kind) {
        localStorage.setItem(BACKUP_KEY, new Date().toISOString());
        hideBackupBanner();
        if (window.showSyncToast) window.showSyncToast('ok', `${kind === 'excel' ? 'Excel' : 'JSON'} backup saved`);
    }

    function daysSinceBackup() {
        const last = localStorage.getItem(BACKUP_KEY);
        if (!last) return Infinity;
        return (Date.now() - new Date(last).getTime()) / 86400000;
    }

    // ==============================================================
    // 3) PWA — install prompt & iOS home-screen hint
    // ==============================================================
    let deferredInstallPrompt = null;

    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredInstallPrompt = e;
        const btn = document.getElementById('pwaInstallBtn');
        if (btn) btn.style.display = '';
    });

    function triggerInstall() {
        if (deferredInstallPrompt && typeof deferredInstallPrompt.prompt === 'function') {
            try {
                deferredInstallPrompt.prompt();
                if (deferredInstallPrompt.userChoice && typeof deferredInstallPrompt.userChoice.then === 'function') {
                    deferredInstallPrompt.userChoice.then(() => {
                        deferredInstallPrompt = null;
                        const btn = document.getElementById('pwaInstallBtn');
                        if (btn) btn.style.display = 'none';
                    });
                } else {
                    deferredInstallPrompt = null;
                }
                return;
            } catch (err) {
                console.warn('Install prompt threw, falling back to manual guide:', err);
                deferredInstallPrompt = null;
            }
        }
        if (isIOS()) {
            alert("To install on iPhone/iPad:\n\n1. Tap the Share icon (square with arrow) at the bottom of Safari.\n2. Scroll and tap 'Add to Home Screen'.\n3. Tap 'Add' — Sarvadharani will appear like a normal app.");
        } else {
            alert("To install on your device:\n\n• Chrome (Android/Desktop): Menu → 'Install app' / 'Add to Home screen'.\n• Firefox: Menu → 'Install'.\n• Safari (Mac): File → 'Add to Dock'.\n\nWorks best when this page is opened from a real URL (not a local file).");
        }
    }
    window.triggerInstall = triggerInstall;

    function isIOS() {
        return /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
    }
    function isStandalone() {
        return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
            || window.navigator.standalone === true;
    }

    // Register service worker only when served from a real URL (not file://)
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
        window.addEventListener('load', () => {
            navigator.serviceWorker.register('sw.js').catch(err => {
                console.warn('SW register failed (safe to ignore if sw.js not hosted):', err.message);
            });
        });
    }

    // ==============================================================
    // 4) E-WAY BILL DRAFT — generate JSON per portal schema
    // ==============================================================
    function toDDMMYYYY(iso) {
        // iso may be "2026-02-15" or full ISO. Return "15/02/2026"
        if (!iso) return '';
        const d = new Date(iso);
        if (isNaN(d.getTime())) return iso;
        return `${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}/${d.getFullYear()}`;
    }

    function stateCodeFromGstin(gstin) {
        if (!gstin || gstin.length < 2) return null;
        const n = parseInt(gstin.slice(0, 2), 10);
        return isNaN(n) ? null : n;
    }

    function unitCodeFor(uom) {
        const map = { 'KG': 'KGS', 'Kg': 'KGS', 'GM': 'GMS', 'Gm': 'GMS', 'Quintal': 'QTL', 'QTL': 'QTL', 'Bag': 'BAG', 'Bags': 'BAG', 'Pkt': 'PAC', 'Ltr': 'OTH', 'Pcs': 'NOS', 'Box': 'BOX' };
        return map[uom] || 'OTH';
    }

    function generateEwayBill(txnId) {
        // Pulls a 6-digit PIN code out of a party's free-text address (the
        // Address field already asks for "Street, City, State, Pincode" as
        // one block) so the e-Way Bill JSON carries the party's real
        // location instead of a hardcoded placeholder.
        const extractPincode = (address) => {
            const m = String(address || '').match(/\b(\d{6})\b/);
            return m ? Number(m[1]) : null;
        };

        const s = appState();
        const t = (s.transactions || []).find(x => String(x.id) === String(txnId));
        if (!t) { alert('Voucher not found for e-Way bill'); return; }
        if (!['Sales', 'Purchase', 'DeliveryNote'].includes(t.type)) {
            alert('e-Way Bill is only for Sales, Purchase or Delivery Note vouchers');
            return;
        }
        const party = (s.parties || []).find(p => String(p.id) === String(t.partyId)) || {};
        const isSale = (t.type === 'Sales' || t.type === 'DeliveryNote');

        const partyState  = stateCodeFromGstin(party.gstin) || COMPANY.stateCode;
        const ownGstin    = COMPANY.gstin;
        const ownState    = COMPANY.stateCode;
        const isInterState = (t.taxType === 'INTER');

        const items = (t.items || []).map(it => {
            const stkItem = (s.stockItems || []).find(x => String(x.id) === String(it.itemId)) || {};
            const gst = Number(it.gstRate || 0);
            const cgstRate = isInterState ? 0 : gst / 2;
            const sgstRate = isInterState ? 0 : gst / 2;
            const igstRate = isInterState ? gst : 0;
            return {
                productName: (stkItem.name || 'Item').slice(0, 300),
                productDesc: (stkItem.name || 'Item').slice(0, 300),
                hsnCode: parseInt((stkItem.hsn || '0').toString().replace(/\D/g, ''), 10) || 0,
                quantity: Number(it.qty || 0),
                qtyUnit: unitCodeFor(stkItem.uom),
                taxableAmount: Number((it.taxable || 0).toFixed(2)),
                cgstRate, sgstRate, igstRate, cessRate: 0
            };
        });

        const totTaxable = items.reduce((a, c) => a + c.taxableAmount, 0);
        const cgstValue = isInterState ? 0 : Number(((t.totalTax || 0) / 2).toFixed(2));
        const sgstValue = isInterState ? 0 : Number(((t.totalTax || 0) / 2).toFixed(2));
        const igstValue = isInterState ? Number((t.totalTax || 0).toFixed(2)) : 0;

        const ewb = {
            version: '1.0.0421',
            billLists: [{
                userGstin: ownGstin,
                supplyType: isSale ? 'O' : 'I',
                subSupplyType: '1',
                docType: t.type === 'DeliveryNote' ? 'CHL' : 'INV',
                docNo: (t.invNo || '').slice(0, 16),
                docDate: toDDMMYYYY(t.date),
                fromGstin: isSale ? ownGstin : (party.gstin || 'URP'),
                fromTrdName: isSale ? COMPANY.name : (party.name || 'URP'),
                fromAddr1: (isSale ? COMPANY.addr1 : (party.address || '')).slice(0, 120),
                fromAddr2: '',
                fromPlace: (isSale ? COMPANY.place : '').slice(0, 50),
                fromPincode: isSale ? Number(COMPANY.pincode) : (extractPincode(party.address) || Number(COMPANY.pincode)),
                fromStateCode: isSale ? ownState : partyState,
                actFromStateCode: isSale ? ownState : partyState,
                toGstin: isSale ? (party.gstin || 'URP') : ownGstin,
                toTrdName: isSale ? (party.name || 'URP') : COMPANY.name,
                toAddr1: (isSale ? (party.address || '') : COMPANY.addr1).slice(0, 120),
                toAddr2: '',
                toPlace: (isSale ? '' : COMPANY.place).slice(0, 50),
                toPincode: isSale ? (extractPincode(party.address) || Number(COMPANY.pincode)) : Number(COMPANY.pincode),
                toStateCode: isSale ? partyState : ownState,
                actToStateCode: isSale ? partyState : ownState,
                itemList: items,
                totalValue: Number(totTaxable.toFixed(2)),
                cgstValue, sgstValue, igstValue, cessValue: 0,
                totInvValue: Number((t.grandTotal || 0).toFixed(2)),
                transMode: '1',
                transDistance: '10',
                transporterName: t.driverName || '',
                transporterId: '',
                transDocNo: '',
                transDocDate: '',
                vehicleNo: (t.vehicleNo || '').replace(/\s+/g, '').toUpperCase(),
                vehicleType: (t.vehicleType && /odc/i.test(t.vehicleType)) ? 'O' : 'R'
            }]
        };

        const blob = new Blob([JSON.stringify(ewb, null, 2)], { type: 'application/json' });
        downloadBlob(blob, `ewaybill-${(t.invNo || 'draft').replace(/[^\w-]/g, '_')}.json`);
        if (window.showSyncToast) window.showSyncToast('ok', `e-Way Bill draft ready • ${t.invNo}`);
    }
    window.generateEwayBill = generateEwayBill;

    // ==============================================================
    // UI INJECTION — banners, install button, backup banner,
    // e-Way button on invoice modal, paper-size selector in modal.
    // ==============================================================
    function injectUI() {
        // ---- Weekly backup banner (top of container) ----
        const container = document.querySelector('.container');
        if (!container) return;

        // Top toolbar (install + settings)
        if (!document.getElementById('extrasBar')) {
            const bar = document.createElement('div');
            bar.id = 'extrasBar';
            bar.className = 'extras-bar no-print';
            // Backup JSON/Excel and Print Size were duplicated here AND in
            // Admin > Import/Export Data \u2014 removed from this always-visible
            // strip since Admin is the one real place for them now. Install
            // app is left as the only thing that can still appear here,
            // since it's genuinely a one-time, situational prompt rather
            // than something with a permanent home elsewhere.
            bar.innerHTML = `
                <button type="button" id="pwaInstallBtn" class="btn-inline extras-btn" style="display:none;" onclick="triggerInstall()">Install app</button>`;
            const header = container.querySelector('header');
            if (header && header.parentNode) header.parentNode.insertBefore(bar, header.nextSibling);
            else container.insertBefore(bar, container.firstChild);
        }
        document.body.classList.add('paper-' + getPaperSize());

        // iOS: show install button always (no beforeinstallprompt on iOS)
        if (isIOS() && !isStandalone()) {
            const b = document.getElementById('pwaInstallBtn');
            if (b) b.style.display = '';
        }

        // ---- Weekly backup nudge banner ----
        if (daysSinceBackup() >= 7 && !document.getElementById('backupBanner')) {
            const banner = document.createElement('div');
            banner.id = 'backupBanner';
            banner.className = 'backup-banner no-print';
            const lbl = localStorage.getItem(BACKUP_KEY)
                ? `Last backup: ${new Date(localStorage.getItem(BACKUP_KEY)).toLocaleDateString('en-IN')}`
                : 'You have never taken a local backup.';
            banner.innerHTML = `
                <div>
                    <strong>Weekly backup due</strong>
                    <div class="backup-sub">${lbl} — save a JSON or Excel copy so your books survive even without internet.</div>
                </div>
                <div class="backup-actions">
                    <button type="button" class="btn-inline" onclick="backupJSON()">Backup JSON</button>
                    <button type="button" class="btn-inline" onclick="backupExcel()">Backup Excel</button>
                    <button type="button" class="btn-inline" onclick="document.getElementById('backupBanner').remove()">Dismiss</button>
                </div>`;
            const bar = document.getElementById('extrasBar');
            if (bar && bar.parentNode) bar.parentNode.insertBefore(banner, bar.nextSibling);
            else container.insertBefore(banner, container.firstChild);
        }
        function hideBackupBannerRef() { const b = document.getElementById('backupBanner'); if (b) b.remove(); }
        window.__hideBackupBanner = hideBackupBannerRef;

        // ---- Invoice modal toolbar: Edit + e-Way Bill ----
        // Paper size lives in the dashboard's Print Size control, so having
        // it here too was a duplicate; Edit is what's actually wanted from
        // a voucher you're looking at. e-Way Bill only applies to Sales
        // (goods leaving), so it's shown/hidden per voucher in printInvoice.
        const invModal = document.getElementById('invoiceModal');
        if (invModal && !invModal.querySelector('.extras-invoice-toolbar')) {
            const bar = document.createElement('div');
            bar.className = 'extras-invoice-toolbar no-print';
            bar.innerHTML = `
                <button type="button" class="btn-inline" onclick="navPendingAfterBack = () => openEditModal(currentPrintTxnId); closeInvoiceModal();">Edit</button>
                <button type="button" class="btn-inline" id="ewayBtn" onclick="generateEwayBillFromModal()">e-Way Bill JSON</button>`;
            const box = invModal.querySelector('.invoice-box');
            if (box) box.insertBefore(bar, box.firstChild);
        }
    }

    function hideBackupBanner() {
        if (window.__hideBackupBanner) window.__hideBackupBanner();
    }

    // Track which txn is currently shown in the invoice modal so
    // the e-Way button can generate for it. We wrap printInvoice(txnId).
    const _origPrintInvoice = window.printInvoice;
    let currentInvoiceTxnId = null;
    if (typeof _origPrintInvoice === 'function') {
        window.printInvoice = function (txnId) {
            currentInvoiceTxnId = txnId;
            return _origPrintInvoice.apply(this, arguments);
        };
    }
    window.generateEwayBillFromModal = function () {
        if (currentInvoiceTxnId == null) { alert('Open an invoice first, then click e-Way Bill.'); return; }
        generateEwayBill(currentInvoiceTxnId);
    };

    // Add PWA manifest link if not present
    (function ensureManifest() {
        if (!document.querySelector('link[rel="manifest"]')) {
            const link = document.createElement('link');
            link.rel = 'manifest';
            link.href = 'manifest.json';
            document.head.appendChild(link);
        }
    })();

    // Boot UI once DOM is ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', injectUI);
    } else {
        injectUI();
    }
})();



/* =========================================================
   ADMIN LOGIN GATE
   Each person signs in with their own real Firebase Auth
   email + password (accounts created ahead of time in the
   Firebase Console — no self sign-up from this screen). This
   same sign-in is what the Firestore security rule checks, so
   the login screen and database access are backed by the same
   accounts. Also includes a Financial Year picker (Apr–Mar,
   Indian convention) that just records which year the session
   is working in and shows it as a badge in the header.
========================================================= */
const ACTIVE_FY_KEY = 'sarva_active_fy';

// Indian financial year runs Apr 1 - Mar 31. Returns the starting
// calendar year of the FY that "today" falls in.
function currentFinancialYearStart() {
    const now = new Date();
    return now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
}
function fyLabel(startYear) {
    return `FY ${startYear}-${String(startYear + 1).slice(-2)}`;
}

// Tracks whichever Financial Year is currently chosen on the login
// screen — set by either clicking the "Current Year" chip or picking
// a year from the "Other year" dropdown.
let fySelectedValue = null;

function populateFYOptions() {
    const curBox = document.getElementById('fyCurrentOption');
    const sel = document.getElementById('fyOtherSelect');
    if (!curBox || !sel) return;

    const cur = currentFinancialYearStart();
    const saved = Number(localStorage.getItem(ACTIVE_FY_KEY)) || cur;
    fySelectedValue = saved;

    curBox.innerHTML = `<span class="fy-current-label">${fyLabel(cur)}</span><span class="fy-current-sub">Current Year</span>`;
    curBox.onclick = () => {
        fySelectedValue = cur;
        curBox.classList.add('active');
        sel.value = '';
    };

    sel.innerHTML = '<option value="">Other year\u2026</option>';
    // One year ahead through four years back, newest first, skipping
    // the current year since that's already covered by the chip.
    for (let y = cur + 1; y >= cur - 4; y--) {
        if (y === cur) continue;
        const opt = document.createElement('option');
        opt.value = y;
        opt.textContent = fyLabel(y);
        sel.appendChild(opt);
    }
    sel.onchange = () => {
        if (sel.value) {
            fySelectedValue = Number(sel.value);
            curBox.classList.remove('active');
        } else {
            fySelectedValue = cur;
            curBox.classList.add('active');
        }
    };

    // Reflect whatever was saved last time (may not be the current year).
    if (saved === cur) {
        curBox.classList.add('active');
        sel.value = '';
    } else {
        curBox.classList.remove('active');
        sel.value = String(saved);
    }
}

function selectedFY() {
    return fySelectedValue || currentFinancialYearStart();
}

function dismissLoginError() {
    document.getElementById('loginError').style.display = 'none';
}

// Login now goes straight through real Firebase Auth — each person
// signs in with their own email + password (created ahead of time by
// an admin in the Firebase Console, not self-registered here). There
// is no shared local password anymore; Firestore's security rule
// checks this same sign-in, so the login screen and the database
// access are backed by the same real accounts.
function handleAdminLogin(e) {
    e.preventDefault();
    const email = document.getElementById('loginUser').value.trim();
    const p = document.getElementById('loginPass').value;
    const btn = document.getElementById('loginSubmitBtn');
    dismissLoginError();
    btn.disabled = true;
    btn.textContent = 'Signing in\u2026';

    cloudAuth.signInWithEmailAndPassword(email, p)
        .then(() => {
            const fy = selectedFY();
            localStorage.setItem(ACTIVE_FY_KEY, String(fy));
            enterApp(fy);
        })
        .catch(err => {
            document.getElementById('loginErrorText').textContent = 'Invalid email or password!';
            document.getElementById('loginError').style.display = 'flex';
        })
        .finally(() => {
            btn.disabled = false;
            btn.textContent = 'Login';
        });
    return false;
}

function enterApp(fy) {
    document.getElementById('loginGate').style.display = 'none';
    const badge = document.getElementById('fyActiveBadge');
    if (badge) {
        badge.textContent = fyLabel(Number(fy || localStorage.getItem(ACTIVE_FY_KEY) || currentFinancialYearStart()));
        badge.style.display = 'inline-block';
    }
    if (typeof applyRolePermissions === 'function') applyRolePermissions();
    localStorage.removeItem('sds_bg_since');
}

async function logoutAdmin() {
    if (!(await confirmAsync('Log out of the admin panel?'))) return;
    cloudAuth.signOut().finally(() => location.reload());
}

// ---------- Auto-logout ----------
// One rule only: backgrounded for 30+ minutes \u2192 signed out on return.
// While the app is on screen and active, no timer runs at all — this is
// purely about how long it sat unattended in the background, never about
// idle time while someone's actually looking at it. Force-closing the app
// (swiping it away from recents) deliberately does NOT log anyone out:
// Firebase keeps the session, so relaunching resumes straight into the
// app, exactly like any other reopen.
const AUTO_LOGOUT_MS = 30 * 60 * 1000;

function autoLogout() {
    localStorage.removeItem('sds_bg_since');
    cloudAuth.signOut().finally(() => location.reload());
}

function initAutoLogout() {
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            // Only worth recording if someone is actually signed in —
            // otherwise this would fire while the login screen itself is
            // merely backgrounded, which shouldn't log anyone out of
            // anything since there's no session yet to time out.
            if (document.getElementById('loginGate').style.display === 'none') {
                localStorage.setItem('sds_bg_since', String(Date.now()));
            }
        } else {
            const since = Number(localStorage.getItem('sds_bg_since') || 0);
            localStorage.removeItem('sds_bg_since');
            if (since && (Date.now() - since) >= AUTO_LOGOUT_MS) {
                autoLogout();
            }
        }
    });
}
initAutoLogout();

// ---- Change Password (updates the client-side login gate only) ----
function openChangePasswordModal() {
    document.getElementById('changePasswordForm').reset();
    document.getElementById('changePasswordError').style.display = 'none';
    document.getElementById('changePasswordSuccess').style.display = 'none';
    document.getElementById('changePasswordModal').style.display = 'flex';
    document.getElementById('cpCurrent').focus();
}

function closeChangePasswordModal() {
    document.getElementById('changePasswordModal').style.display = 'none';
}

function showChangePasswordError(msg) {
    document.getElementById('changePasswordErrorText').textContent = msg;
    document.getElementById('changePasswordError').style.display = 'flex';
    document.getElementById('changePasswordSuccess').style.display = 'none';
}

function handleChangePassword(e) {
    e.preventDefault();
    const current = document.getElementById('cpCurrent').value;
    const next = document.getElementById('cpNew').value;
    const confirmVal = document.getElementById('cpConfirm').value;
    const user = cloudAuth.currentUser;

    if (!user) {
        showChangePasswordError('You are not signed in.');
        return false;
    }
    if (next.length < 6) {
        showChangePasswordError('New password must be at least 6 characters.');
        return false;
    }
    if (next !== confirmVal) {
        showChangePasswordError('New password and confirmation do not match.');
        return false;
    }
    if (next === current) {
        showChangePasswordError('New password must be different from the current one.');
        return false;
    }

    // Firebase requires a recent sign-in before it will let you change a
    // password, so re-prove identity with the current password first.
    const credential = firebase.auth.EmailAuthProvider.credential(user.email, current);
    user.reauthenticateWithCredential(credential)
        .then(() => user.updatePassword(next))
        .then(() => {
            document.getElementById('changePasswordError').style.display = 'none';
            document.getElementById('changePasswordSuccess').style.display = 'flex';
            document.getElementById('changePasswordForm').reset();
        })
        .catch(err => {
            if (err.code === 'auth/wrong-password' || err.code === 'auth/invalid-credential' || err.code === 'auth/invalid-login-credentials') {
                showChangePasswordError('Current password is incorrect.');
            } else {
                showChangePasswordError('Could not update password. Please try again.');
                console.error('Password change failed:', err);
            }
        });
    return false;
}

// ---- Company Address & Mobile Number (Settings) ----
// Both are purely local display/print details — empty by default, never
// synced to Firestore, never required to use the app. They're read once
// on page load (see applyCompanyDetailsToUI below) and re-applied instantly
// whenever saved, so every place the company name appears (login screen,
// app header, printed invoice, printed ledger statement) shows the same
// values without needing a page reload.
const COMPANY_ADDRESS_KEY = 'sarva_company_address';
const COMPANY_MOBILE_KEY = 'sarva_company_mobile';
const COMPANY_TIN_KEY = 'sarva_company_tin';
const COMPANY_BANK_NAME_KEY = 'sarva_company_bank_name';
const COMPANY_BANK_ACC_KEY = 'sarva_company_bank_acc';
const COMPANY_BANK_IFSC_KEY = 'sarva_company_bank_ifsc';

function getCompanyAddress() {
    return localStorage.getItem(COMPANY_ADDRESS_KEY) || '';
}
function getCompanyMobile() {
    return localStorage.getItem(COMPANY_MOBILE_KEY) || '';
}
function getCompanyTin() {
    return localStorage.getItem(COMPANY_TIN_KEY) || '';
}
function getCompanyBankName() {
    return localStorage.getItem(COMPANY_BANK_NAME_KEY) || '';
}
function getCompanyBankAcc() {
    return localStorage.getItem(COMPANY_BANK_ACC_KEY) || '';
}
function getCompanyBankIfsc() {
    return localStorage.getItem(COMPANY_BANK_IFSC_KEY) || '';
}

function openCompanyAddressModal() {
    document.getElementById('companyAddressForm').reset();
    document.getElementById('companyAddressInput').value = getCompanyAddress();
    document.getElementById('companyAddressSuccess').style.display = 'none';
    document.getElementById('companyAddressModal').style.display = 'flex';
    document.getElementById('companyAddressInput').focus();
}
function closeCompanyAddressModal() {
    document.getElementById('companyAddressModal').style.display = 'none';
}
function handleSaveCompanyAddress(e) {
    e.preventDefault();
    const value = document.getElementById('companyAddressInput').value.trim();
    localStorage.setItem(COMPANY_ADDRESS_KEY, value);
    applyCompanyDetailsToUI();
    document.getElementById('companyAddressSuccess').style.display = 'flex';
    return false;
}

function openCompanyMobileModal() {
    document.getElementById('companyMobileForm').reset();
    document.getElementById('companyMobileInput').value = getCompanyMobile();
    document.getElementById('companyMobileError').style.display = 'none';
    document.getElementById('companyMobileSuccess').style.display = 'none';
    document.getElementById('companyMobileModal').style.display = 'flex';
    document.getElementById('companyMobileInput').focus();
}
function closeCompanyMobileModal() {
    document.getElementById('companyMobileModal').style.display = 'none';
}
function handleSaveCompanyMobile(e) {
    e.preventDefault();
    const raw = document.getElementById('companyMobileInput').value.trim();
    // Light validation only: allow digits, spaces, +, -, ( ) so Indian
    // numbers with or without a country code both work. Blank is fine —
    // that's how it clears the field back to "not shown".
    if (raw && !/^[0-9+\-()\s]{6,20}$/.test(raw)) {
        document.getElementById('companyMobileErrorText').textContent = 'Please enter a valid phone number.';
        document.getElementById('companyMobileError').style.display = 'flex';
        document.getElementById('companyMobileSuccess').style.display = 'none';
        return false;
    }
    localStorage.setItem(COMPANY_MOBILE_KEY, raw);
    applyCompanyDetailsToUI();
    document.getElementById('companyMobileError').style.display = 'none';
    document.getElementById('companyMobileSuccess').style.display = 'flex';
    return false;
}

function openCompanyBankModal() {
    document.getElementById('companyBankForm').reset();
    document.getElementById('companyTinInput').value = getCompanyTin();
    document.getElementById('companyBankNameInput').value = getCompanyBankName();
    document.getElementById('companyBankAccInput').value = getCompanyBankAcc();
    document.getElementById('companyBankIfscInput').value = getCompanyBankIfsc();
    document.getElementById('companyBankSuccess').style.display = 'none';
    document.getElementById('companyBankModal').style.display = 'flex';
    document.getElementById('companyTinInput').focus();
}
function closeCompanyBankModal() {
    document.getElementById('companyBankModal').style.display = 'none';
}
function handleSaveCompanyBank(e) {
    e.preventDefault();
    localStorage.setItem(COMPANY_TIN_KEY, document.getElementById('companyTinInput').value.trim());
    localStorage.setItem(COMPANY_BANK_NAME_KEY, document.getElementById('companyBankNameInput').value.trim());
    localStorage.setItem(COMPANY_BANK_ACC_KEY, document.getElementById('companyBankAccInput').value.trim());
    localStorage.setItem(COMPANY_BANK_IFSC_KEY, document.getElementById('companyBankIfscInput').value.trim());
    document.getElementById('companyBankSuccess').style.display = 'flex';
    return false;
}

// Pushes the current saved address/mobile (or hides the row if empty)
// into every place the company's own details are shown. Safe to call
// even if some of these elements aren't in the DOM yet.
function applyCompanyDetailsToUI() {
    const addr = getCompanyAddress();
    const mobile = getCompanyMobile();
    const mobileLabel = mobile ? `Mobile: ${mobile}` : '';

    const targets = [
        { addr: 'loginCompanyAddress', mobile: 'loginCompanyMobile' },
        { addr: 'invCompanyAddress', mobile: 'invCompanyMobile' },
        { addr: 'ledgerCompanyAddress', mobile: 'ledgerCompanyMobile' }
    ];
    targets.forEach(t => {
        const addrEl = document.getElementById(t.addr);
        const mobileEl = document.getElementById(t.mobile);
        if (addrEl) {
            addrEl.textContent = addr;
            addrEl.style.display = addr ? 'block' : 'none';
        }
        if (mobileEl) {
            mobileEl.textContent = mobileLabel;
            mobileEl.style.display = mobile ? 'block' : 'none';
        }
    });
}

document.addEventListener('DOMContentLoaded', () => {
    populateFYOptions();
    applyCompanyDetailsToUI();
    document.getElementById('loginUser').focus();
});

// Restores the session automatically on reload — Firebase Auth keeps
// people signed in on this device/browser until they log out, so a
// returning user skips straight past the login screen. This applies
// equally after a force-close: swiping the app away from recents is
// treated as an ordinary close, not a logout.
cloudAuth.onAuthStateChanged(user => {
    if (user) {
        enterApp(localStorage.getItem(ACTIVE_FY_KEY));
    }
});

