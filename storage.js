import { supabaseUrl, supabasePublishableKey } from './config.js';

const workoutFields = 'id,workout_date,notes,sets,revision';

async function localRequest(path, method = 'GET', body) {
  const response = await fetch('./api/' + path, {
    method,
    ...(body === undefined ? {} : {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('The local Gym Ledger server is unavailable. Run node server.mjs and open its address.');
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

const localStore = {
  kind: 'local',
  list: () => localRequest('workouts'),
  create: workout => localRequest('workouts', 'POST', workout),
  update: (workout, revision) => localRequest('workouts/' + workout.id, 'PUT', { ...workout, revision }),
  remove: (id, revision) => localRequest('workouts/' + id, 'DELETE', { revision }),
  import: backup => localRequest('import', 'POST', backup),
};

function loadSupabase() {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
    script.onload = () => resolve(window.supabase);
    script.onerror = () => reject(new Error('Could not load sign-in. Check your connection and try again.'));
    document.head.append(script);
  });
}

function dataOrThrow(result) {
  if (result.error) {
    if (['PGRST205', '42P01', '42501'].includes(result.error.code)) {
      throw new Error('Gym Ledger cannot access the workout table. Check that the Supabase SQL setup ran in this project.');
    }
    if (result.error.code === '23505') {
      throw new Error('This workout already exists. Check History before retrying.');
    }
    throw new Error(result.error.message);
  }
  return result.data;
}

function requireChanged(row) {
  if (!row) throw new Error('This workout changed or was removed. Refresh History before editing it again.');
  return row;
}

async function cloudStore() {
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/.test(supabaseUrl)
      || !/^sb_publishable_[a-zA-Z0-9_-]+$/.test(supabasePublishableKey)) {
    throw new Error('Set the Supabase project URL and a publishable key in config.js.');
  }
  const { createClient } = await loadSupabase();
  const client = createClient(supabaseUrl, supabasePublishableKey);
  const table = () => client.from('workout_sessions');

  return {
    kind: 'cloud',
    async currentUser() {
      return dataOrThrow(await client.auth.getSession()).session?.user ?? null;
    },
    watchSession(listener) {
      client.auth.onAuthStateChange((event, session) => {
        if (event === 'SIGNED_OUT' || event === 'SIGNED_IN') {
          setTimeout(() => listener(session?.user ?? null), 0);
        }
      });
    },
    async signIn(email, password) {
      return dataOrThrow(await client.auth.signInWithPassword({ email, password })).user;
    },
    async signOut() {
      dataOrThrow(await client.auth.signOut({ scope: 'local' }));
    },
    async list() {
      const workouts = [];
      let cursor;
      for (;;) {
        let query = table().select(workoutFields)
          .order('workout_date', { ascending: false }).order('id', { ascending: false }).limit(500);
        if (cursor) {
          const { workout_date: date, id } = cursor;
          query = query.or('workout_date.lt.' + date + ',and(workout_date.eq.' + date + ',id.lt.' + id + ')');
        }
        const rows = dataOrThrow(await query);
        if (rows.length === 0) return workouts;
        workouts.push(...rows);
        cursor = rows.at(-1);
      }
    },
    async create(workout) {
      return dataOrThrow(await table().insert(workout, { defaultToNull: false }).select(workoutFields).single());
    },
    async update(workout, revision) {
      return requireChanged(dataOrThrow(await table().update({ ...workout, revision: revision + 1 })
        .eq('id', workout.id).eq('revision', revision).select(workoutFields).maybeSingle()));
    },
    async remove(id, revision) {
      requireChanged(dataOrThrow(await table().delete().eq('id', id).eq('revision', revision).select('id').maybeSingle()));
    },
    async import(backup) {
      if (backup.workouts.length === 0) return { imported: 0 };
      const rows = dataOrThrow(await table().upsert(backup.workouts, {
        onConflict: 'user_id,id',
        ignoreDuplicates: true,
        defaultToNull: false,
      }).select('id'));
      return { imported: rows.length };
    },
  };
}

export async function connect() {
  if (supabaseUrl || supabasePublishableKey) return cloudStore();

  if (['localhost', '127.0.0.1'].includes(location.hostname)) {
    const status = await localRequest('status');
    if (status.gymLedger) return localStore;
  }
  throw new Error('This copy needs a database connection. Follow the phone setup in README.md, or run the local SQLite version.');
}
