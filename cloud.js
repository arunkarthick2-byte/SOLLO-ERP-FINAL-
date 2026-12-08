// ==========================================
// SOLLO ERP - GOOGLE DRIVE CLOUD SYNC
// ==========================================

const CLIENT_ID = '965559909950-a9g92ipjvdof9s38r4g4c9avkj86lphf.apps.googleusercontent.com';
const SCOPES = 'https://www.googleapis.com/auth/drive.file';
const DISCOVERY_DOC = 'https://www.googleapis.com/discovery/v1/apis/drive/v3/rest';

let tokenClient;
let gapiInited = false;
let gisInited = false;
const fetchWithTimeout = async (url, options = {}, timeoutMs = 25000) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } catch (err) {
        if (err && err.name === 'AbortError') {
            throw new Error('Cloud request timed out. Check your internet connection and try again.');
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }
};

// 1. Initialize Google API Client
window.gapiLoaded = () => {
    gapi.load('client', async () => {
        try {
            // ENTERPRISE FIX: Wrap the Google API in a shield to prevent ad-blockers from crashing the app!
            await gapi.client.init({ discoveryDocs: [DISCOVERY_DOC] });
            gapiInited = true;
            maybeEnableButtons();
        } catch (err) {
            console.error("Google API Blocked by Firewall/Ad-Blocker:", err);
            if (window.Utils) window.Utils.showToast("⚠️ Cloud Sync blocked by your network or ad-blocker!");
        }
    });
};

// 2. Initialize Google Identity Services
window.gisLoaded = () => {
    tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: CLIENT_ID,
        scope: SCOPES,
        callback: '', // Defined dynamically at request time
    });
    gisInited = true;
    maybeEnableButtons();
};

const maybeEnableButtons = () => {
    if (gapiInited && gisInited) {
        // 🚨 ENTERPRISE FIX: Trigger the exact pending sync count if the app is ready!
        if (window.app && typeof window.app.checkPendingSyncs === 'function') {
            window.app.checkPendingSyncs();
        } else {
            const statusEl = document.getElementById('cloud-status-tab');
            if(statusEl) {
                statusEl.innerText = 'Google Drive Sync Ready';
                statusEl.style.color = 'var(--md-success)';
                statusEl.style.background = 'rgba(20, 108, 46, 0.1)';
            }
        }
    }
};

const Cloud = {
    authenticate: (callback) => {
        if (!gapiInited || !gisInited) {
            if (window.Utils) window.Utils.alertModal("Google Cloud Services are still loading. Please check your internet connection.", "Loading");
            return;
        }
        if (gapi.client.getToken() === null) {
            // Prompt the user to log in
            tokenClient.callback = async (resp) => {
                // ENTERPRISE FIX: Gracefully handle aborted logins instead of throwing an unhandled exception that breaks the app!
                if (resp.error !== undefined) {
                    console.error("Google Auth Error:", resp.error);
                    if (window.Utils) window.Utils.alertModal("Google Drive login was cancelled or failed.", "Auth Failed");
                    return; 
                }
                callback();
            };
            tokenClient.requestAccessToken({ prompt: 'consent' });
        } else {
            // Already logged in
            callback();
            // FIX: Removed Cloud.autoBackup() from here to prevent a massive Race Condition!
            // Running a manual backup and an auto-backup at the exact same millisecond causes Drive API crashes.
        }
    },

    autoBackup: async () => {
        // Halt if API isn't loaded
        if (!gapiInited || !gisInited) return;
        
        // ENTERPRISE FIX: COMPLETELY KILL THE SILENT TOKEN REQUEST!
        // Google Auth violently interrupts the screen to check accounts even when prompt is set to ''.
        // Auto-backup will now ONLY run if the user is already actively logged in!
        if (gapi.client.getToken() === null) {
            console.warn("Cloud Sync skipped: User not logged in this session.");
            return; 
        }
        
        const firmKey = (window.app && window.app.state && window.app.state.firmId) ? window.app.state.firmId : 'firm1';
        const lastBackup = localStorage.getItem(`sollo_last_backup_${firmKey}`);
        const isDirty = localStorage.getItem(`sollo_data_dirty_${firmKey}`) === '1' || localStorage.getItem('sollo_data_dirty') === '1';
        const now = Date.now();
        const elapsed = lastBackup ? (now - parseInt(lastBackup, 10)) : Infinity;
        if (lastBackup && !isDirty) return false;
        if (!lastBackup || elapsed > 300000) {
            console.log("Triggering silent background auto-backup...");
            try {
                // FIX: Call the globally mapped export function directly
                const data = await window.exportDatabase(); 

                // 🚀 ENTERPRISE UPGRADE: Web Worker JSON Stringification
                // Offloads the massive string-building process to a background thread so the UI never stutters!
                const file = await new Promise((resolveWorker, rejectWorker) => {
                    const workerCode = `
                        self.onmessage = function(e) {
                            try {
                                const result = JSON.stringify(e.data);
                                self.postMessage({ success: true, payload: result });
                            } catch (err) {
                                self.postMessage({ success: false, error: err.message });
                            }
                        };
                    `;
                    const blobUrl = URL.createObjectURL(new Blob([workerCode], { type: 'application/javascript' }));
                    const worker = new Worker(blobUrl);

                    worker.onmessage = function(e) {
                        if (e.data.success) {
                            resolveWorker(new Blob([e.data.payload], { type: 'application/json' }));
                        } else {
                            rejectWorker(new Error("Worker stringification failed"));
                        }
                        worker.terminate();
                        URL.revokeObjectURL(blobUrl);
                    };

                    worker.onerror = function(err) {
                        rejectWorker(err);
                        worker.terminate();
                        URL.revokeObjectURL(blobUrl);
                    };

                    worker.postMessage(data); // Send the heavy data to the background core!
                });
                
                // ENTERPRISE FIX: Auto-Backup must also isolate by Firm ID to stop cross-company overwrites!
                const activeFirmId = (window.app && window.app.state) ? window.app.state.firmId : 'firm1';
                const backupFileName = `SOLLO_ERP_Backup_${activeFirmId}.json`;
                
                const metadata = { 'name': backupFileName, 'mimeType': 'application/json' };

                // 🚨 ENTERPRISE FIX: Use Local Storage to remember the File ID and prevent duplicate file creation!
                let finalFileId = localStorage.getItem(`sollo_drive_file_id_${activeFirmId}`);

                if (!finalFileId) {
                    let response = await gapi.client.drive.files.list({
                        q: `name='${backupFileName}' and trashed=false`,
                        spaces: 'drive', 
                        orderBy: 'modifiedTime desc',
                        fields: 'files(id)'
                    });

                    if (response.result.files.length > 0) {
                        finalFileId = response.result.files[0].id;
                        localStorage.setItem(`sollo_drive_file_id_${activeFirmId}`, finalFileId);
                        
                        if (response.result.files.length > 1) {
                            for (let i = 1; i < response.result.files.length; i++) {
                                await gapi.client.drive.files.delete({ fileId: response.result.files[i].id });
                            }
                        }
                    } else {
                        // Create new file shell
                        const metaRes = await fetchWithTimeout('https://www.googleapis.com/drive/v3/files', {
                            method: 'POST',
                            headers: new Headers({
                                'Authorization': 'Bearer ' + (gapi.client.getToken()?.access_token || ''),
                                'Content-Type': 'application/json'
                            }),
                            body: JSON.stringify(metadata)
                        });
                        if (!metaRes.ok) throw new Error('Drive file creation failed (' + metaRes.status + ')');
                        const metaData = await metaRes.json();
                        finalFileId = metaData.id;
                        localStorage.setItem(`sollo_drive_file_id_${activeFirmId}`, finalFileId);
                    }
                }
                let uploadRes = await fetchWithTimeout(`https://www.googleapis.com/upload/drive/v3/files/${finalFileId}?uploadType=media`, {
                    method: 'PATCH',
                    headers: new Headers({
                        'Authorization': 'Bearer ' + (gapi.client.getToken()?.access_token || ''),
                        'Content-Type': 'application/json'
                    }),
                    body: file
                });

                if (uploadRes.ok) {
                    Cloud._autoBackup401Retried = false;
                    Cloud._autoBackup404Retried = false;
                    localStorage.setItem(`sollo_last_backup_${activeFirmId}`, now.toString());
                    localStorage.removeItem(`sollo_data_dirty_${activeFirmId}`);
                    localStorage.setItem('sollo_last_backup', now.toString());
                    localStorage.removeItem('sollo_data_dirty');
                    if (window.app && typeof window.app.checkPendingSyncs === 'function') window.app.checkPendingSyncs();
                    if (window.UI && typeof window.UI.updateSettingsHealth === 'function') window.UI.updateSettingsHealth();
                    if (window.Utils) window.Utils.showToast("☁️ Auto-Backup Completed in Background!");
                    return true;
                } else if (uploadRes.status === 404) {
                    localStorage.removeItem(`sollo_drive_file_id_${activeFirmId}`);
                    if (!Cloud._autoBackup404Retried) {
                        Cloud._autoBackup404Retried = true;
                        return window.Cloud.autoBackup();
                    }
                    Cloud._autoBackup404Retried = false;
                } else if (uploadRes.status === 401) {
                    console.warn("⚠️ Token expired. Attempting silent background renewal...");
                    
                    // 🚨 ENTERPRISE FIX: The Silent Token Renewer!
                    // If the 1-hour token expires, quietly ask Google for a new one without showing a popup!
                    tokenClient.callback = async (resp) => {
                        if (resp.error !== undefined) {
                            gapi.client.setToken(null);
                            if (window.Utils) window.Utils.showToast("⚠️ Cloud Sync Paused. Please manually Backup to reconnect.");
                            
                            // 🚨 iOS FIX: Turn the Cloud Status pill Red so the user visually sees the background sync stopped!
                            const statusEl = document.getElementById('cloud-status-tab');
                            if(statusEl) {
                                statusEl.innerText = 'Sync Paused (Tap Backup)';
                                statusEl.style.color = 'var(--md-error)';
                                statusEl.style.background = 'rgba(186, 26, 26, 0.1)';
                            }
                        } else if (!Cloud._autoBackup401Retried) {
                            Cloud._autoBackup401Retried = true;
                            console.log("✅ Token renewed silently! Resuming background backup...");
                            window.Cloud.autoBackup();
                        } else {
                            Cloud._autoBackup401Retried = false;
                            gapi.client.setToken(null);
                        }
                    };
                    
                    // 🚨 ENTERPRISE FIX: Google Identity v3 requires 'none' for silent token renewal!
                    tokenClient.requestAccessToken({ prompt: 'none' });
                }
            } catch (e) {
                console.error("Auto backup failed quietly", e);
            }
        }
    },

    backup: async () => {
        Cloud.authenticate(async () => {
            window.Utils.showToast("Preparing Backup...");
            try {
                // FIX: Call the globally mapped export function directly
                const data = await window.exportDatabase(); 

                // 🚀 ENTERPRISE UPGRADE: Web Worker JSON Stringification
                // Offloads the massive string-building process to a background thread so the UI never stutters!
                const file = await new Promise((resolveWorker, rejectWorker) => {
                    const workerCode = `
                        self.onmessage = function(e) {
                            try {
                                const result = JSON.stringify(e.data);
                                self.postMessage({ success: true, payload: result });
                            } catch (err) {
                                self.postMessage({ success: false, error: err.message });
                            }
                        };
                    `;
                    const blobUrl = URL.createObjectURL(new Blob([workerCode], { type: 'application/javascript' }));
                    const worker = new Worker(blobUrl);

                    worker.onmessage = function(e) {
                        if (e.data.success) {
                            resolveWorker(new Blob([e.data.payload], { type: 'application/json' }));
                        } else {
                            rejectWorker(new Error("Worker stringification failed"));
                        }
                        worker.terminate();
                        URL.revokeObjectURL(blobUrl);
                    };

                    worker.onerror = function(err) {
                        rejectWorker(err);
                        worker.terminate();
                        URL.revokeObjectURL(blobUrl);
                    };

                    worker.postMessage(data); // Send the heavy data to the background core!
                });
                
                // ENTERPRISE FIX: Isolate cloud backups by Firm ID to prevent cross-company overwrites!
                const activeFirmId = (window.app && window.app.state) ? window.app.state.firmId : 'firm1';
                const backupFileName = `SOLLO_ERP_Backup_${activeFirmId}.json`;
                
                const metadata = {
                    'name': backupFileName,
                    'mimeType': 'application/json'
                };

                window.Utils.showToast("Uploading to Google Drive...");

                // 🚨 ENTERPRISE FIX: Use Local Storage to remember the File ID and prevent duplicate file creation!
                let finalFileId = localStorage.getItem(`sollo_drive_file_id_${activeFirmId}`);

                if (!finalFileId) {
                    let response = await gapi.client.drive.files.list({
                        q: `name='${backupFileName}' and trashed=false`,
                        spaces: 'drive', 
                        orderBy: 'modifiedTime desc',
                        fields: 'files(id)'
                    });

                    if (response.result.files.length > 0) {
                        finalFileId = response.result.files[0].id;
                        localStorage.setItem(`sollo_drive_file_id_${activeFirmId}`, finalFileId);
                        
                        if (response.result.files.length > 1) {
                            for (let i = 1; i < response.result.files.length; i++) {
                                await gapi.client.drive.files.delete({ fileId: response.result.files[i].id });
                            }
                        }
                    } else {
                        // Create new file shell
                        const metaRes = await fetchWithTimeout('https://www.googleapis.com/drive/v3/files', {
                            method: 'POST',
                            headers: new Headers({
                                'Authorization': 'Bearer ' + (gapi.client.getToken()?.access_token || ''),
                                'Content-Type': 'application/json'
                            }),
                            body: JSON.stringify(metadata)
                        });
                        if (!metaRes.ok) throw new Error('Drive file creation failed (' + metaRes.status + ')');
                        const metaData = await metaRes.json();
                        finalFileId = metaData.id;
                        localStorage.setItem(`sollo_drive_file_id_${activeFirmId}`, finalFileId);
                    }
                }
                let uploadRes = await fetchWithTimeout(`https://www.googleapis.com/upload/drive/v3/files/${finalFileId}?uploadType=media`, {
                    method: 'PATCH',
                    headers: new Headers({
                        'Authorization': 'Bearer ' + (gapi.client.getToken()?.access_token || ''),
                        'Content-Type': 'application/json'
                    }),
                    body: file
                });

                if (uploadRes.ok) {
                    Cloud._backup404Retried = false;
                    // NEW: Save the timestamp of this successful backup
                    localStorage.setItem(`sollo_last_backup_${activeFirmId}`, Date.now().toString());
                    localStorage.removeItem(`sollo_data_dirty_${activeFirmId}`);
                    localStorage.setItem('sollo_last_backup', Date.now().toString());
                    localStorage.removeItem('sollo_data_dirty');
                    if (window.app && typeof window.app.checkPendingSyncs === 'function') window.app.checkPendingSyncs();
                    if (window.UI && typeof window.UI.updateSettingsHealth === 'function') window.UI.updateSettingsHealth();
                    // 🚨 SOLLO FIX: Upgraded the fading Toast to an unmissable Alert Modal!
                    if (window.Utils) window.Utils.alertModal("Your data has been securely backed up to Google Drive.", "✅ Backup Successful");
                } else {
                    if (uploadRes.status === 404) {
                        localStorage.removeItem(`sollo_drive_file_id_${activeFirmId}`);
                        if (!Cloud._backup404Retried) {
                            Cloud._backup404Retried = true;
                            return window.Cloud.backup();
                        }
                        Cloud._backup404Retried = false;
                        if (window.Utils) window.Utils.alertModal("Google Drive backup file could not be recreated (404). Please try again.", "Backup Failed");
                        return;
                    }
                    if (uploadRes.status === 401) {
                        gapi.client.setToken(null); // Clear expired token to force re-auth
                        if (window.Utils) window.Utils.alertModal("Cloud session expired. Please click Backup again to re-authenticate.", "Session Expired");
                        return;
                    }
                    throw new Error('Upload failed');
                }
            } catch (e) {
                console.error(e);
                if (window.Utils) window.Utils.alertModal("Cloud Backup Failed: " + (e.message || "Connection Error"), "Backup Error");
            }
        });
    },

    // ==========================================
    // 🚨 ENTERPRISE UPGRADE: SMART SYNC MERGE ENGINE
    // ==========================================
    smartMerge: async (cloudData) => {
        window.Utils.showToast("Analyzing and Merging Data...");
        const storeNames = Object.keys(cloudData);
        let puts = [];
        let deletes = []; // <-- Added to track items that must die!
        
        // 🚨 ENTERPRISE FIX: Restore LocalStorage AppSettings safely (skip device/session keys)!
        if (cloudData.appSettings && cloudData.appSettings.length > 0) {
            const settings = cloudData.appSettings[0];
            const deviceKeys = new Set(['sollo_sync_lock', 'sollo_last_backup', 'sollo_app_pin', 'sollo_biometric_enabled', 'sollo_gst_api_key']);
            Object.keys(settings).forEach(key => {
                if (!deviceKeys.has(key) && !key.startsWith('sollo_drive_file_id_') && !key.startsWith('sollo_last_backup_') && !key.startsWith('sollo_data_dirty_')) {
                    localStorage.setItem(key, settings[key]);
                }
            });
            console.log("⚙️ App Settings & Themes Restored via Smart Merge!");
        }

        // 🚨 CRITICAL BUG FIX: The "Zombie Data" Shield!
        // Process the Cloud's Recycle Bin first. If an item was deleted on another device, 
        // we must explicitly delete it from THIS device, otherwise it resurrects!
        const trashedKeys = new Set();
        try {
            const localTrash = window.getAllRecords ? await window.getAllRecords('trash') : [];
            localTrash.forEach(tr => { if (tr._module && tr.id) trashedKeys.add(`${tr._module}:${tr.id}`); });
        } catch (e) { console.warn('Could not read local trash'); }
        if (cloudData.trash && Array.isArray(cloudData.trash)) {
            for (let t = 0; t < cloudData.trash.length; t++) {
                const trashedRecord = cloudData.trash[t];
                if (trashedRecord._module && trashedRecord.id) {
                    let localActive = null;
                    try {
                        if (window.getRecordById) localActive = await window.getRecordById(trashedRecord._module, trashedRecord.id);
                    } catch (e) {}
                    const deletedAt = trashedRecord._deletedAt || trashedRecord._lastModified || '';
                    const localMod = (localActive && localActive._lastModified) ? localActive._lastModified : '';
                    if (localActive && localMod && deletedAt && localMod > deletedAt) continue;
                    trashedKeys.add(`${trashedRecord._module}:${trashedRecord.id}`);
                    deletes.push({ store: trashedRecord._module, id: trashedRecord.id });
                    puts.push({ store: 'trash', data: trashedRecord });
                }
            }
        }
        
        for (let i = 0; i < storeNames.length; i++) {
            const storeName = storeNames[i];
            if (storeName === 'appSettings' || storeName === 'trash') continue; // Skip trash here since we just handled it safely!
            
            const cloudRecords = cloudData[storeName];
            if (!Array.isArray(cloudRecords)) continue;
            
            // Get local records safely to compare
            let localRecords = [];
            try {
                if (window.getAllRecords) localRecords = await window.getAllRecords(storeName);
            } catch (e) { console.warn(`Could not read local store: ${storeName}`); }
            
            const localMap = {};
            // 🚨 ENTERPRISE FIX: Fallback to firmId so Business Profiles don't get permanently lost!
            localRecords.forEach(r => { 
                const key = r.id || r.firmId;
                if (key) localMap[key] = r; 
            });
            
            for (let j = 0; j < cloudRecords.length; j++) {
                const cloudRecord = cloudRecords[j];
                const key = cloudRecord.id || cloudRecord.firmId;
                if (!key || trashedKeys.has(`${storeName}:${key}`)) continue;
                
                const localRecord = localMap[key];
                
                if (!localRecord) {
                    // Record is new in the cloud, add it to phone safely
                    puts.push({ store: storeName, data: cloudRecord });
                } else {
                    // Record exists in both! Compare strict timestamps to keep the newest edit!
                    // 🚨 PERFORMANCE FIX: Direct string comparison for ISO dates is 100x faster than 'new Date()' on massive databases!
                    const cloudTime = cloudRecord._lastModified || '';
                    const localTime = localRecord._lastModified || '';
                    
                    if (cloudTime > localTime) {
                        puts.push({ store: storeName, data: cloudRecord });
                    }
                }
            }
        }
        
        // Execute the atomic batch save!
        if ((puts.length > 0 || deletes.length > 0) && window.executeAtomicBatch) {
            console.log(`Merging ${puts.length} updates and ${deletes.length} deletions from the cloud...`);
            await window.executeAtomicBatch(puts, deletes, true);
        } else {
            console.log("Local database is already perfectly up to date!");
        }
    },

    restore: async () => {
        Cloud.authenticate(async () => {
            window.Utils.showToast("Searching Google Drive...");
            try {
                const activeFirmId = (window.app && window.app.state) ? window.app.state.firmId : 'firm1';
                let response = await gapi.client.drive.files.list({
                    q: `name = 'SOLLO_ERP_Backup_${activeFirmId}.json' and mimeType='application/json' and trashed=false`,
                    spaces: 'drive',
                    orderBy: 'modifiedTime desc',
                    fields: 'files(id, name, modifiedTime)'
                });

                if (response.result.files.length === 0) {
                    if (window.Utils) await window.Utils.alertModal("No backup found on your Google Drive. Please create a backup first.", "No Backup Found");
                    return;
                }

                const fileId = response.result.files[0].id;
                const foundName = response.result.files[0].name;
                const modDate = new Date(response.result.files[0].modifiedTime).toLocaleString();

                if (window.Utils) {
                    // 🚨 FIX: Restored TRUE Overwrite functionality! If a user restores, they want to undo mistakes!
                    const isConfirmed = await window.Utils.confirmModal(`Found backup: ${foundName}\nDate: ${modDate}\n\nDo you want to RESTORE this? WARNING: This will completely replace your current app data with this backup!`, "Restore Cloud Data", true);
                    if (!isConfirmed) return;
                }

                window.Utils.showToast("Downloading Backup...");

                let fileRes = await fetchWithTimeout(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
                    headers: new Headers({ 'Authorization': 'Bearer ' + (gapi.client.getToken()?.access_token || '') }),
                }, 35000);

                if (fileRes.ok) {
                    let jsonData = await fileRes.json();
                    
                    // 🚨 FIX: Use the bulletproof importDatabase engine to do a TRUE restore and wipe mistakes!
                    if (typeof window.importDatabase === 'function') {
                        await window.importDatabase(jsonData);
                    } else {
                        await Cloud.smartMerge(jsonData); // Failsafe
                    }
                    
                    window.Utils.showToast("✅ Restore Successful! Reloading...");
                    setTimeout(() => window.location.reload(), 1500);
                } else {
                    if (fileRes.status === 401) {
                        gapi.client.setToken(null);
                        if (window.Utils) window.Utils.alertModal("Cloud session expired. Please click Sync again to re-authenticate.", "Session Expired");
                        return;
                    }
                    throw new Error('Download failed');
                }
            } catch (e) {
                console.error(e);
                if (window.Utils) window.Utils.alertModal("Cloud Sync Failed: " + (e.message || "Connection Error"), "Sync Error");
            }
        });
    }
};

window.Cloud = Cloud;

// ==========================================
// ENTERPRISE UPGRADE: SILENT BACKGROUND SYNC
// ==========================================
const executeBackgroundBackup = async () => {
    if (!window.Cloud || typeof window.Cloud.autoBackup !== 'function') return;
    
    // 🚨 ENTERPRISE UPGRADE: BACKGROUND SYNC API
    // If offline, register a sync event so the Service Worker remembers to do it later!
    if (!navigator.onLine) {
        if ('serviceWorker' in navigator && 'SyncManager' in window) {
            navigator.serviceWorker.ready.then(reg => {
                return reg.sync.register('sollo-auto-backup');
            }).then(() => {
                console.log("☁️ Offline: Background Sync registered for Drive Backup.");
            }).catch(err => {
                console.warn("Background Sync registration skipped:", err);
            });
        }
        return;
    }

    // 🚨 STABILITY FIX: The Cross-Tab Sync Shield!
    // If you have multiple tabs open, this prevents them all from attacking Google Drive at the exact same millisecond!
    const lastSyncAttempt = parseInt(localStorage.getItem('sollo_sync_lock')) || 0;
    if (Date.now() - lastSyncAttempt < 15000) {
        console.log("☁️ Another tab is already syncing. Yielding to prevent API crash.");
        return; // Another tab claimed the lock less than 15 seconds ago!
    }
    localStorage.setItem('sollo_sync_lock', Date.now().toString());

    // 🚨 ENTERPRISE FIX: The Multi-Thread Sync Shield!
    // Physically locks the local tab engine so it cannot fire multiple simultaneous uploads!
    if (window.isCloudSyncing) return;
    window.isCloudSyncing = true; 

    // 🚨 ENTERPRISE FIX: 60-Second Timeout Fallback
    const safetyUnlock = setTimeout(() => { window.isCloudSyncing = false; }, 60000);

    try {
        const firms = await window.getAllRecords('firms');
        if (firms && firms.length > 0) {
            if (typeof gapi !== 'undefined' && gapi.client && gapi.client.getToken() !== null) {
                await window.Cloud.autoBackup();
            }
        }
    } catch (err) { 
        console.warn("Database not ready for auto-backup yet."); 
    } finally {
        clearTimeout(safetyUnlock);
        // Safely unlock the engine immediately when the process finishes!
        window.isCloudSyncing = false; 
    }
};

// 1. Initial boot backup (Runs 15 seconds after app opens)
setTimeout(executeBackgroundBackup, 15000);

// 2. ENTERPRISE FIX: The "App Switch" Trigger!
// Backgrounding an app kills active fetch streams! We MUST defer the backup until the exact millisecond the user RETURNS to the app!
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
        // App is back in focus and network is active. Safe to run background checks!
        if (window.visibilityBackupTimeout) clearTimeout(window.visibilityBackupTimeout);
        window.visibilityBackupTimeout = setTimeout(executeBackgroundBackup, 2000); // 2-second buffer to let the UI render first
    }
});

// 3. (REMOVED) The "Offline Recovery" Trigger was causing a Race Condition! 
// It is now strictly handled by the safe 2-second debouncer in app.js.

// ==========================================
// 🚀 CLOUD ENGINE: GOOGLE DRIVE THROTTLER
// ==========================================
// Prevents Google Drive API rate-limiting by bundling rapid sync requests
if (!window.Cloud) window.Cloud = {};

window.Cloud.syncDebounceTimer = null;
window.Cloud.safeAutoSync = () => {
    // If another sync was requested recently, cancel it and restart the 3-second timer
    if (window.Cloud.syncDebounceTimer) clearTimeout(window.Cloud.syncDebounceTimer);
    
    window.Cloud.syncDebounceTimer = setTimeout(() => {
        executeBackgroundBackup();
    }, 3000); 
};
