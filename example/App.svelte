<script lang="ts">
  import { onMount } from 'svelte';
  import { SynclibDatabase, SynclibOperation, type Change } from '../src/index';

  let db: SynclibDatabase | null = null;
  let users: Array<{ id: string; name: string; email: string }> = [];
  let pendingChanges: Change[] = [];
  let schemaVersion = 0;

  // Form state
  let newName = '';
  let newEmail = '';
  let status = '';

  onMount(async () => {
    try {
      // Open database
      db = await SynclibDatabase.open({
        databaseName: 'example.db'
      });

      // Run migrations
      await runMigrations();

      // Load initial data
      loadUsers();
      loadPendingChanges();
    } catch (error) {
      status = `Error: ${error}`;
    }
  });

  async function runMigrations() {
    if (!db) return;

    const currentVersion = db.getSchemaVersion();
    schemaVersion = currentVersion;

    if (currentVersion < 1) {
      // Create users table
      db.exec(`
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          email TEXT NOT NULL
        )
      `);
      await db.setSchemaVersion(1);
      schemaVersion = 1;
    }
  }

  function loadUsers() {
    if (!db) return;
    try {
      users = db.read('SELECT * FROM users ORDER BY name') as Array<{
        id: string;
        name: string;
        email: string;
      }>;
    } catch (error) {
      status = `Error loading users: ${error}`;
    }
  }

  function loadPendingChanges() {
    if (!db) return;
    try {
      pendingChanges = db.getPendingChanges();
    } catch (error) {
      status = `Error loading changes: ${error}`;
    }
  }

  async function addUser() {
    if (!db || !newName || !newEmail) return;

    try {
      const id = crypto.randomUUID();

      await db.write({
        tableName: 'users',
        rowId: id,
        operation: SynclibOperation.INSERT,
        sql: `INSERT INTO users (id, name, email) VALUES (?, ?, ?)`,
        params: [id, newName, newEmail],
        data: JSON.stringify({ id, name: newName, email: newEmail })
      });

      newName = '';
      newEmail = '';
      status = 'User added successfully!';

      loadUsers();
      loadPendingChanges();
    } catch (error) {
      status = `Error adding user: ${error}`;
    }
  }

  async function deleteUser(userId: string) {
    if (!db) return;

    try {
      await db.write({
        tableName: 'users',
        rowId: userId,
        operation: SynclibOperation.DELETE,
        sql: `DELETE FROM users WHERE id = ?`,
        params: [userId],
        data: null
      });

      status = 'User deleted successfully!';

      loadUsers();
      loadPendingChanges();
    } catch (error) {
      status = `Error deleting user: ${error}`;
    }
  }

  async function simulateSync() {
    if (!db) return;

    try {
      status = 'Syncing...';

      // In a real app, you would send these to your server
      const changes = db.getPendingChanges();

      // Simulate server response
      await new Promise(resolve => setTimeout(resolve, 1000));

      // Mark all changes as synced
      if (changes.length > 0) {
        await db.markSynced(changes[changes.length - 1].seqnum);
        status = `Synced ${changes.length} change(s) successfully!`;
      } else {
        status = 'No changes to sync';
      }

      loadPendingChanges();
    } catch (error) {
      status = `Error syncing: ${error}`;
    }
  }

  async function clearDatabase() {
    if (!db) return;

    if (confirm('Are you sure you want to clear all data?')) {
      try {
        db.exec('DELETE FROM users');
        db.exec('DELETE FROM _synclib_changes');
        status = 'Database cleared!';
        loadUsers();
        loadPendingChanges();
      } catch (error) {
        status = `Error clearing database: ${error}`;
      }
    }
  }
</script>

<main>
  <h1>Synclib Example - User Management</h1>

  <div class="info">
    <p>Schema Version: {schemaVersion}</p>
    <p>Pending Changes: {pendingChanges.length}</p>
    {#if status}
      <p class="status">{status}</p>
    {/if}
  </div>

  <div class="form">
    <h2>Add User</h2>
    <input
      type="text"
      placeholder="Name"
      bind:value={newName}
    />
    <input
      type="email"
      placeholder="Email"
      bind:value={newEmail}
    />
    <button on:click={addUser}>Add User</button>
  </div>

  <div class="users">
    <h2>Users ({users.length})</h2>
    {#each users as user}
      <div class="user-card">
        <div class="user-info">
          <strong>{user.name}</strong>
          <span>{user.email}</span>
        </div>
        <button class="delete-btn" on:click={() => deleteUser(user.id)}>
          Delete
        </button>
      </div>
    {:else}
      <p>No users yet. Add one above!</p>
    {/each}
  </div>

  <div class="changes">
    <h2>Pending Changes</h2>
    {#each pendingChanges as change}
      <div class="change-card">
        <div>
          <strong>Seq #{change.seqnum}</strong> - {change.operation}
        </div>
        <div class="change-detail">
          Table: {change.tableName}, Row ID: {change.rowId}
        </div>
      </div>
    {:else}
      <p>No pending changes</p>
    {/each}
  </div>

  <div class="actions">
    <button class="sync-btn" on:click={simulateSync}>
      Sync Changes
    </button>
    <button class="danger-btn" on:click={clearDatabase}>
      Clear Database
    </button>
  </div>
</main>

<style>
  main {
    max-width: 800px;
    margin: 0 auto;
    padding: 2rem;
    font-family: system-ui, -apple-system, sans-serif;
  }

  h1 {
    color: #333;
    margin-bottom: 1rem;
  }

  h2 {
    color: #555;
    font-size: 1.25rem;
    margin-bottom: 1rem;
  }

  .info {
    background: #f5f5f5;
    padding: 1rem;
    border-radius: 8px;
    margin-bottom: 2rem;
  }

  .info p {
    margin: 0.5rem 0;
  }

  .status {
    color: #0066cc;
    font-weight: 500;
  }

  .form {
    background: white;
    border: 1px solid #ddd;
    padding: 1.5rem;
    border-radius: 8px;
    margin-bottom: 2rem;
  }

  .form input {
    width: 100%;
    padding: 0.75rem;
    margin-bottom: 1rem;
    border: 1px solid #ddd;
    border-radius: 4px;
    font-size: 1rem;
  }

  .form button {
    background: #0066cc;
    color: white;
    border: none;
    padding: 0.75rem 1.5rem;
    border-radius: 4px;
    cursor: pointer;
    font-size: 1rem;
    font-weight: 500;
  }

  .form button:hover {
    background: #0052a3;
  }

  .users, .changes {
    margin-bottom: 2rem;
  }

  .user-card {
    display: flex;
    justify-content: space-between;
    align-items: center;
    background: white;
    border: 1px solid #ddd;
    padding: 1rem;
    border-radius: 4px;
    margin-bottom: 0.5rem;
  }

  .user-info {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .user-info strong {
    color: #333;
  }

  .user-info span {
    color: #666;
    font-size: 0.875rem;
  }

  .delete-btn {
    background: #dc3545;
    color: white;
    border: none;
    padding: 0.5rem 1rem;
    border-radius: 4px;
    cursor: pointer;
    font-size: 0.875rem;
  }

  .delete-btn:hover {
    background: #c82333;
  }

  .change-card {
    background: #fff9e6;
    border: 1px solid #ffd700;
    padding: 1rem;
    border-radius: 4px;
    margin-bottom: 0.5rem;
  }

  .change-detail {
    color: #666;
    font-size: 0.875rem;
    margin-top: 0.25rem;
  }

  .actions {
    display: flex;
    gap: 1rem;
  }

  .sync-btn {
    background: #28a745;
    color: white;
    border: none;
    padding: 0.75rem 1.5rem;
    border-radius: 4px;
    cursor: pointer;
    font-size: 1rem;
    font-weight: 500;
  }

  .sync-btn:hover {
    background: #218838;
  }

  .danger-btn {
    background: #6c757d;
    color: white;
    border: none;
    padding: 0.75rem 1.5rem;
    border-radius: 4px;
    cursor: pointer;
    font-size: 1rem;
  }

  .danger-btn:hover {
    background: #5a6268;
  }
</style>
