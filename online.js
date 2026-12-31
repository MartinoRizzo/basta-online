
import { db, conectarFirebase } from './firebase.js';
import {
  ref, get, update, onValue, runTransaction, onDisconnect, remove
} from 'firebase/database';

const $ = (s) => document.querySelector(s);

const TURN_SECONDS = 15;
const TURN_DURATION_MS = TURN_SECONDS * 1000;

const letters = [...'ABCDEFGHIJKLMNÑOPQRSTUVWXYZ'];

const defaultCategories = [
  'Un animal','Una comida','Un país o ciudad','Una profesión','Una película','Una marca',
  'Un nombre de mujer','Un nombre de hombre','Un deporte','Una fruta o verdura','Algo de la escuela',
  'Un objeto de la cocina','Un cantante o banda','Un personaje famoso','Algo que da miedo'
];

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({
  '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
}[c]));

const codeChars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

let app;
let uid = null;
let playerName = 'Jugador';
let roomCode = null;
let roomData = null;

let unsubscribe = null;
let offsetUnsubscribe = null;
let timer = null;

let serverOffset = 0;
let screen = 'menu';
let localMessage = '';
let busy = false;
let timeoutBusy = false;

function serverNow() {
  return Date.now() + serverOffset;
}

function makeCode() {
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += codeChars[Math.floor(Math.random() * codeChars.length)];
  }
  return out;
}

function showMessage(msg) {
  localMessage = msg;
  render();
}

function stopListening() {
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }

  if (offsetUnsubscribe) {
    offsetUnsubscribe();
    offsetUnsubscribe = null;
  }

  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

function roomRef() {
  return ref(db, `rooms/${roomCode}`);
}

function getLocalSettings() {
  let saved = {};

  try {
    saved = JSON.parse(localStorage.getItem('basta') || '{}') || {};
  } catch {}

  const own = Array.isArray(saved.cu) ? saved.cu : [];
  const cats = saved.only && own.length
    ? own
    : [...defaultCategories, ...own];

  return {
    seconds: TURN_SECONDS,
    gameType: ['clasico', 'puntos', 'rondas'].includes(saved.gameType)
      ? saved.gameType
      : 'clasico',
    categories: cats.length ? cats : defaultCategories
  };
}

async function ensureAuth() {
  if (!uid) {
    const user = await conectarFirebase();
    uid = user.uid;
  }

  return uid;
}

function attachRoomListener() {
  stopListening();

  offsetUnsubscribe = onValue(
    ref(db, '.info/serverTimeOffset'),
    snap => {
      serverOffset = Number(snap.val()) || 0;
    }
  );

  unsubscribe = onValue(
    roomRef(),
    snap => {
      roomData = snap.val();

      if (!roomData) {
        stopListening();
        roomCode = null;
        screen = 'menu';
        localMessage = 'La sala ya no existe.';
        render();
        return;
      }

      if (roomData.status === 'lobby') {
        screen = 'lobby';
      } else if (
        roomData.status === 'playing' ||
        roomData.status === 'roundEnd'
      ) {
        screen = 'playing';
      } else if (roomData.status === 'finished') {
        screen = 'finished';
      } else {
        screen = 'lobby';
      }

      render();
    },
    err => showMessage('No se pudo leer la sala: ' + err.message)
  );

  timer = setInterval(() => {
    updateCountdown();
    checkTurnTimeout();
  }, 250);
}

async function createRoom() {
  if (busy) return;

  busy = true;
  render();

  try {
    await ensureAuth();

    const settings = getLocalSettings();
    settings.seconds = TURN_SECONDS;

    let code;
    let created = false;

    for (let i = 0; i < 8 && !created; i++) {
      code = makeCode();

      const r = ref(db, `rooms/${code}`);

      const result = await runTransaction(
        r,
        current => {
          if (current !== null) return;

          return {
            hostUid: uid,
            status: 'lobby',
            createdAt: Date.now(),
            settings,
            players: {
              [uid]: {
                uid,
                name: playerName,
                connected: true,
                joinedAt: Date.now(),
                points: 0,
                wins: 0,
                eliminated: false
              }
            },
            game: null
          };
        },
        { applyLocally: false }
      );

      created = result.committed;
    }

    if (!created) {
      throw new Error('No se pudo generar un código. Probá otra vez.');
    }

    roomCode = code;
    screen = 'lobby';
    localMessage = 'Sala creada. Compartí el código con tus amigos.';

    await onDisconnect(
      ref(db, `rooms/${code}/players/${uid}/connected`)
    ).set(false);

    attachRoomListener();

  } catch (e) {
    showMessage('Error al crear la sala: ' + e.message);
  } finally {
    busy = false;
    render();
  }
}

async function joinRoom() {
  const input = $('#online-code');
  const code = (input?.value || '').trim().toUpperCase();

  if (!/^[A-HJ-NP-Z2-9]{6}$/.test(code)) {
    showMessage('Ingresá un código válido de 6 caracteres.');
    return;
  }

  if (busy) return;

  busy = true;
  render();

  try {
    await ensureAuth();

    const r = ref(db, `rooms/${code}`);

    // Se conserva la comprobación previa de la versión que funcionaba.
    const roomSnapshot = await get(r);
    const existingRoom = roomSnapshot.val();

    if (!existingRoom) {
      throw new Error('La sala no existe. Revisá el código.');
    }

    if (existingRoom.status !== 'lobby') {
      throw new Error('La partida ya empezó o terminó.');
    }

    const result = await runTransaction(r, current => {
      if (!current || current.status !== 'lobby') return;

      current.players = current.players || {};

      if (current.players[uid]) {
        current.players[uid].connected = true;
        current.players[uid].name = playerName;
        return current;
      }

      if (Object.keys(current.players).length >= 8) return;

      current.players[uid] = {
        uid,
        name: playerName,
        connected: true,
        joinedAt: Date.now(),
        points: 0,
        wins: 0,
        eliminated: false
      };

      return current;
    });

    if (!result.committed) {
      throw new Error(
        'La sala no existe, ya empezó o está completa (máximo 8 jugadores).'
      );
    }

    roomCode = code;
    screen = 'lobby';
    localMessage = 'Te uniste a la sala.';

    await onDisconnect(
      ref(db, `rooms/${code}/players/${uid}/connected`)
    ).set(false);

    await update(
      ref(db, `rooms/${code}/players/${uid}`),
      {
        connected: true,
        name: playerName
      }
    );

    attachRoomListener();

  } catch (e) {
    showMessage('No se pudo entrar: ' + e.message);
  } finally {
    busy = false;
    render();
  }
}

function sortedPlayers(data = roomData) {
  return Object.values(data?.players || {}).sort(
    (a, b) => (a.joinedAt || 0) - (b.joinedAt || 0)
  );
}

function activePlayers(game) {
  return (game.order || []).filter(
    id => game.players?.[id] && !game.players[id].eliminated
  );
}

async function startOnlineGame() {
  if (!roomData || roomData.hostUid !== uid) return;
  if (roomData.status !== 'lobby') return;

  const ids = sortedPlayers().map(p => p.uid);

  if (ids.length < 2) {
    showMessage('Necesitan al menos 2 jugadores para empezar.');
    return;
  }

  const settings = roomData.settings || getLocalSettings();
  const categories = Array.isArray(settings.categories) && settings.categories.length
    ? settings.categories
    : defaultCategories;

  const first = ids[0];

  const game = {
    round: 1,
    turnIndex: 0,
    currentUid: first,
    turnId: 1,
    used: [],
    category: categories[Math.floor(Math.random() * categories.length)],
    deadline: serverNow() + TURN_DURATION_MS,
    seconds: TURN_SECONDS,
    gameType: settings.gameType || 'clasico',
    order: ids,
    players: {},
    status: 'playing',
    roundWins: {},
    message: '¡Comienza la partida!'
  };

  ids.forEach(id => {
    const p = roomData.players[id];

    game.players[id] = {
      name: p.name,
      points: 0,
      wins: 0,
      eliminated: false
    };
  });

  await update(roomRef(), {
    status: 'playing',
    game
  });
}

async function advanceLetter(letter) {
  if (!roomData?.game || busy) return;

  busy = true;

  try {
    const gref = ref(db, `rooms/${roomCode}/game`);

    await runTransaction(gref, g => {
      if (
        !g ||
        g.status !== 'playing' ||
        g.currentUid !== uid ||
        serverNow() >= g.deadline ||
        (g.used || []).includes(letter)
      ) {
        return;
      }

      g.seconds = TURN_SECONDS;
      g.used = [...(g.used || []), letter];

      if (g.gameType === 'puntos' && g.players?.[uid]) {
        g.players[uid].points = (g.players[uid].points || 0) + 1;
      }

      const active = activePlayers(g);

      if (!active.length) return g;

      const idx = active.indexOf(uid);
      const next = active[(idx + 1) % active.length];

      if ((g.used || []).length >= letters.length) {
        g.used = [];
      }

      // El cambio de jugador y el reinicio del reloj se guardan juntos.
      g.currentUid = next;
      g.turnId = (g.turnId || 0) + 1;
      g.deadline = serverNow() + TURN_DURATION_MS;
      g.message = `${g.players[uid].name} eligió ${letter}.`;

      return g;
    });

  } catch (e) {
    showMessage('No se pudo registrar la letra: ' + e.message);
  } finally {
    busy = false;
  }
}

async function checkTurnTimeout() {
  const g = roomData?.game;

  // Sólo el anfitrión administra los vencimientos.
  if (!roomData || roomData.hostUid !== uid) return;
  if (timeoutBusy) return;

  if (
    !g ||
    g.status !== 'playing' ||
    !g.deadline ||
    serverNow() < g.deadline
  ) {
    return;
  }

  timeoutBusy = true;

  try {
    const turnId = g.turnId;
    const expiredUid = g.currentUid;

    await runTransaction(
      ref(db, `rooms/${roomCode}/game`),
      current => {
        if (
          !current ||
          current.status !== 'playing' ||
          current.turnId !== turnId ||
          current.currentUid !== expiredUid ||
          serverNow() < current.deadline
        ) {
          return;
        }

        if (current.players?.[expiredUid]) {
          current.players[expiredUid].eliminated = true;
        }

        const active = activePlayers(current);

        current.message =
          `${current.players?.[expiredUid]?.name || 'Un jugador'} se quedó sin tiempo.`;

        if (active.length <= 1) {
          current.status = 'roundEnd';
          current.winnerUid = active[0] || null;

          if (active[0]) {
            current.players[active[0]].wins =
              (current.players[active[0]].wins || 0) + 1;
          }
        } else {
          const oldIndex = current.order.indexOf(expiredUid);
          let next = null;

          for (let i = 1; i <= current.order.length; i++) {
            const candidate =
              current.order[(oldIndex + i) % current.order.length];

            if (active.includes(candidate)) {
              next = candidate;
              break;
            }
          }

          current.currentUid = next;
          current.turnId = (current.turnId || 0) + 1;
          current.seconds = TURN_SECONDS;
          current.deadline = serverNow() + TURN_DURATION_MS;
        }

        return current;
      }
    );

  } catch (e) {
    console.error('Error al procesar el vencimiento:', e);
  } finally {
    timeoutBusy = false;
  }
}

async function nextOnlineRound() {
  if (!roomData || roomData.hostUid !== uid || !roomData.game) return;

  const gref = ref(db, `rooms/${roomCode}/game`);

  await runTransaction(gref, current => {
    if (!current || current.status !== 'roundEnd') return;

    const players = { ...current.players };

    Object.values(players).forEach(p => {
      p.eliminated = false;
    });

    const ids = current.order.filter(
      id => roomData.players?.[id]
    );

    if (!ids.length) return;

    const categories =
      roomData.settings?.categories?.length
        ? roomData.settings.categories
        : defaultCategories;

    const round = (current.round || 1) + 1;

    const category =
      categories[Math.floor(Math.random() * categories.length)];

    return {
      ...current,
      round,
      players,
      currentUid: ids[0],
      turnIndex: 0,
      turnId: (current.turnId || 0) + 1,
      seconds: TURN_SECONDS,
      used: [],
      category,
      deadline: serverNow() + TURN_DURATION_MS,
      status: 'playing',
      winnerUid: null,
      message: `Comienza la ronda ${round}.`
    };
  });
}

async function closeRoom() {
  if (roomData?.hostUid === uid) {
    await remove(roomRef());
  }

  leaveRoom();
}

function leaveRoom() {
  stopListening();

  roomCode = null;
  roomData = null;
  screen = 'menu';
  localMessage = '';

  render();
}

function updateCountdown() {
  if (screen !== 'playing') return;

  const g = roomData?.game;
  const element = $('#online-countdown');

  if (!g || !element) return;

  if (g.status === 'roundEnd') {
    element.textContent = '🏁';
    return;
  }

  const remain = Math.max(
    0,
    Math.ceil((g.deadline - serverNow()) / 1000)
  );

  element.textContent = remain;
  element.classList.toggle('hot', remain <= 3);
}

function render() {
  if (!app) return;

  if (screen === 'menu') {
    app.innerHTML = `
      <div class="topline">
        <h1>BASTA</h1>
        <button class="secondary" id="online-exit">Volver</button>
      </div>

      <div class="panel">
        <h2>🌐 Jugar online</h2>
        <p>Creá una sala o entrá con el código de un amigo. Hasta 8 jugadores.</p>

        <label>Tu nombre</label>
        <input id="online-name" maxlength="14" value="${esc(playerName)}" placeholder="Tu nombre">

        <button class="big" id="online-create" ${busy ? 'disabled' : ''}>
          Crear sala
        </button>

        <h2>Unirse a una sala</h2>

        <input
          id="online-code"
          maxlength="6"
          placeholder="CÓDIGO DE 6 LETRAS"
          style="text-transform:uppercase;letter-spacing:4px;text-align:center"
        >

        <button
          class="secondary"
          id="online-join"
          style="width:100%;margin-top:8px"
          ${busy ? 'disabled' : ''}
        >
          Entrar a la sala
        </button>
      </div>

      ${localMessage ? `<div class="notice">${esc(localMessage)}</div>` : ''}

      <p class="muted">La partida online necesita conexión a internet.</p>
    `;

  } else if (screen === 'lobby') {
    const players = sortedPlayers();
    const host = roomData?.hostUid === uid;

    app.innerHTML = `
      <div class="topline">
        <h1>BASTA</h1>
        <button class="secondary" id="online-leave">Salir</button>
      </div>

      <div class="panel" style="text-align:center">
        <p>CÓDIGO DE LA SALA</p>
        <h1 style="font-size:48px;letter-spacing:7px">${esc(roomCode)}</h1>
        <button class="secondary" id="online-copy">Copiar código</button>
      </div>

      <h2>Jugadores (${players.length}/8)</h2>

      <ul class="list">
        ${players.map(p => `
          <li>
            <span>
              ${esc(p.name)}
              ${p.uid === roomData.hostUid ? '👑' : ''}
              ${p.uid === uid ? '(vos)' : ''}
            </span>
            <span>${p.connected ? '🟢 Conectado' : '⚪ Desconectado'}</span>
          </li>
        `).join('')}
      </ul>

      <div class="panel">
        <p>${host ? 'Sos el anfitrión.' : 'Esperando a que el anfitrión inicie la partida.'}</p>
        <p>Modo: ${esc(roomData.settings?.gameType || 'clásico')} · Turnos: ${TURN_SECONDS}s</p>

        ${host ? `
          <button class="big" id="online-start" ${players.length < 2 ? 'disabled' : ''}>
            Empezar partida
          </button>
        ` : ''}
      </div>

      ${localMessage ? `<div class="notice">${esc(localMessage)}</div>` : ''}
    `;

  } else if (screen === 'playing' || screen === 'finished') {
    const g = roomData?.game || {};
    const players = sortedPlayers();
    const current = g.players?.[g.currentUid];
    const mine = g.currentUid === uid;
    const remain = Math.max(
      0,
      Math.ceil((g.deadline - serverNow()) / 1000)
    );

    const roundEnd = g.status === 'roundEnd';

    const ranking = (g.order || [])
      .map(id => ({
        id,
        ...(g.players?.[id] || {})
      }))
      .sort(
        (a, b) =>
          (b.points || 0) - (a.points || 0) ||
          (b.wins || 0) - (a.wins || 0)
      );

    app.innerHTML = `
      <div class="topline">
        <h1>BASTA</h1>
        <button class="secondary" id="online-leave">Salir</button>
      </div>

      <div class="sb">
        ${players.map(p => {
          const gp = g.players?.[p.uid] || {};

          return `
            <div class="pl ${gp.eliminated ? 'out' : ''} ${p.uid === g.currentUid ? 'cur' : ''}">
              <b>${esc(p.name)}</b>
              <span>${gp.points || 0} pts · 🏆 ${gp.wins || 0}</span>
            </div>
          `;
        }).join('')}
      </div>

      <p class="muted" style="text-align:center">
        Ronda ${g.round || 1} · ${esc(g.gameType || 'clásico')}
      </p>

      <div class="card">${esc(g.category || 'Categoría')}</div>

      <button
        class="go run ${remain <= 3 ? 'hot' : ''}"
        id="online-countdown"
        style="font-size:56px"
      >
        ${roundEnd ? '🏁' : remain}
      </button>

      <p class="msg">
        ${
          roundEnd
            ? `¡${esc(g.players?.[g.winnerUid]?.name || 'Nadie')} gana la ronda!`
            : mine
              ? '¡Tu turno! Decí una palabra y tocá una letra.'
              : `Turno de ${esc(current?.name || 'otro jugador')}`
        }
      </p>

      <div class="keys">
        ${letters.map(l => `
          <button
            class="key ${(g.used || []).includes(l) ? 'used' : ''}"
            data-online-letter="${l}"
            ${
              mine && !roundEnd && !(g.used || []).includes(l)
                ? ''
                : 'disabled'
            }
          >
            ${l}
          </button>
        `).join('')}
      </div>

      ${
        roundEnd
          ? `
            <div class="panel">
              <h2>Resultado de la ronda</h2>

              <ul class="list">
                ${ranking.map(p => `
                  <li>
                    <span>${esc(p.name)}</span>
                    <span>${p.points || 0} pts · ${p.wins || 0} rondas</span>
                  </li>
                `).join('')}
              </ul>

              ${
                roomData.hostUid === uid
                  ? `<button class="big" id="online-next">Siguiente ronda</button>`
                  : ''
              }
            </div>
          `
          : ''
      }

      ${g.message ? `<div class="notice">${esc(g.message)}</div>` : ''}
    `;
  }
}

function attach() {
  app = document.querySelector('#app');

  if (!app) return;

  const inject = () => {
    if (!app.querySelector('#online-open') && app.querySelector('#play')) {
      const b = document.createElement('button');

      b.className = 'secondary';
      b.id = 'online-open';
      b.textContent = '🌐 Jugar online';
      b.style.cssText = 'width:100%;margin-top:10px';

      app.querySelector('#play').insertAdjacentElement('afterend', b);
    }
  };

  new MutationObserver(inject).observe(app, {
    childList: true,
    subtree: true
  });

  inject();

  app.addEventListener('click', async e => {
    const b = e.target.closest('button');

    if (!b) return;

    if (b.id === 'online-open') {
      screen = 'menu';
      localMessage = '';
      render();

    } else if (b.id === 'online-exit') {
      leaveRoom();

    } else if (b.id === 'online-create') {
      playerName = ($('#online-name')?.value || '').trim() || 'Jugador';
      await createRoom();

    } else if (b.id === 'online-join') {
      playerName =
        ($('#online-name')?.value || playerName).trim() || 'Jugador';

      await joinRoom();

    } else if (b.id === 'online-copy') {
      try {
        await navigator.clipboard.writeText(roomCode);
        showMessage('Código copiado.');
      } catch {
        showMessage('Tu código es ' + roomCode);
      }

    } else if (b.id === 'online-leave') {
      leaveRoom();

    } else if (b.id === 'online-start') {
      await startOnlineGame();

    } else if (b.dataset.onlineLetter) {
      await advanceLetter(b.dataset.onlineLetter);

    } else if (b.id === 'online-next') {
      await nextOnlineRound();
    }
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', attach);
} else {
  attach();
}
