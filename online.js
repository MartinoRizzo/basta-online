import { db, conectarFirebase } from './firebase.js';
import {
  ref, get, update, onValue, runTransaction, onDisconnect, remove, serverTimestamp
} from 'firebase/database';

const $ = (s) => document.querySelector(s);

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
const availableTimes = [5, 10, 15, 20, 30];
const DEFAULT_TURN_SECONDS = 15;

// Tolerancia para evitar vencimientos por pequeñas diferencias de reloj.
const TURN_GRACE_MS = 600;

let app, uid = null, playerName = 'Jugador';
let roomCode = null, roomData = null;
let unsubscribe = null, offsetUnsub = null, timer = null;
let screen = 'menu', localMessage = '', busy = false;
let timeoutBusy = false;
let mainMenuHTML = null;
let selectedSeconds = DEFAULT_TURN_SECONDS;
let serverTimeOffset = 0;

function makeCode(){
  let out = '';
  for(let i = 0; i < 6; i++){
    out += codeChars[Math.floor(Math.random() * codeChars.length)];
  }
  return out;
}

function serverNow(){
  return Date.now() + serverTimeOffset;
}

function subscribeServerClock(){
  if(offsetUnsub) return;

  const offsetRef = ref(db, '.info/serverTimeOffset');
  offsetUnsub = onValue(offsetRef, snap => {
    const val = Number(snap.val());
    if(Number.isFinite(val)){
      serverTimeOffset = val;
    }
  }, err => {
    console.warn('No se pudo suscribir al reloj del servidor:', err);
  });
}

async function syncServerClock(){
  subscribeServerClock();
  try{
    const snap = await get(ref(db, '.info/serverTimeOffset'));
    const val = Number(snap.val());
    if(Number.isFinite(val)){
      serverTimeOffset = val;
    }
  }catch(e){
    console.warn('No se pudo sincronizar el reloj:', e);
  }
}

function getTurnSeconds(game = roomData?.game){
  const gameSeconds = Number(game?.seconds);
  if(availableTimes.includes(gameSeconds)){
    return gameSeconds;
  }

  const configured = Number(roomData?.settings?.seconds);
  if(availableTimes.includes(configured)){
    return configured;
  }

  return DEFAULT_TURN_SECONDS;
}

function getRemainingSeconds(game = roomData?.game){
  const deadline = Number(game?.deadline);
  if(!deadline) return getTurnSeconds(game);
  return Math.max(0, Math.ceil((deadline - serverNow()) / 1000));
}

function showMessage(msg){
  localMessage = msg;
  render();
}

function stopListening(){
  if(unsubscribe){
    unsubscribe();
    unsubscribe = null;
  }

  if(timer){
    clearInterval(timer);
    timer = null;
  }

  timeoutBusy = false;
}

function roomRef(){
  return ref(db, `rooms/${roomCode}`);
}

function getLocalSettings(){
  let saved = {};

  try{
    saved = JSON.parse(localStorage.getItem('basta') || '{}') || {};
  }catch{}

  const own = Array.isArray(saved.cu) ? saved.cu : [];
  const cats = saved.only && own.length
    ? own
    : [...defaultCategories, ...own];

  return {
    seconds: availableTimes.includes(Number(saved.seconds))
      ? Number(saved.seconds)
      : DEFAULT_TURN_SECONDS,
    gameType: ['clasico','puntos','rondas'].includes(saved.gameType)
      ? saved.gameType
      : 'clasico',
    categories: cats.length ? cats : defaultCategories
  };
}

async function ensureAuth(){
  if(!uid){
    const user = await conectarFirebase();
    uid = user.uid;
  }

  await syncServerClock();
  return uid;
}

function restoreMainMenu(){
  stopListening();

  roomCode = null;
  roomData = null;
  screen = 'menu';
  localMessage = '';
  busy = false;

  if(mainMenuHTML !== null){
    app.innerHTML = mainMenuHTML;
    mainMenuHTML = null;
  }else if(typeof window.R === 'function'){
    window.R();
  }
}

function updateCountdown(){
  if(screen !== 'playing' || !roomData?.game) return;

  const g = roomData.game;
  const counter = $('#online-countdown');
  const goBtn = counter?.closest('button');

  if(!counter || g.status !== 'playing') return;

  const remain = getRemainingSeconds(g);
  counter.textContent = remain;
  counter.classList.toggle('hot', remain <= 3);
  goBtn?.classList.toggle('hot', remain <= 3);
}

function attachRoomListener(){
  stopListening();

  unsubscribe = onValue(roomRef(), snap => {
    roomData = snap.val();

    if(!roomData){
      stopListening();
      roomCode = null;
      screen = 'menu';
      localMessage = 'La sala ya no existe.';
      render();
      return;
    }

    screen = (
      roomData.status === 'playing' ||
      roomData.status === 'roundEnd'
    ) ? 'playing'
      : roomData.status === 'finished' ? 'finished'
      : 'lobby';

    render();
    updateCountdown();
  }, err => {
    showMessage('No se pudo leer la sala: ' + err.message);
  });

  // Actualiza el contador visual cada 200ms y solo el anfitrión verifica vencimientos.
  timer = setInterval(() => {
    if(screen === 'playing'){
      updateCountdown();
      checkTurnTimeout();
    }
  }, 200);
}

async function createRoom(){
  if(busy) return;

  busy = true;
  render();

  try{
    await ensureAuth();

    const settings = getLocalSettings();
    settings.seconds = availableTimes.includes(Number(selectedSeconds))
      ? Number(selectedSeconds)
      : DEFAULT_TURN_SECONDS;

    let code;
    let created = false;

    for(let i = 0; i < 8 && !created; i++){
      code = makeCode();
      const r = ref(db, `rooms/${code}`);

      const result = await runTransaction(r, current => {
        if(current !== null) return;

        return {
          hostUid: uid,
          status: 'lobby',
          createdAt: serverTimestamp(),
          settings,
          players: {
            [uid]: {
              uid,
              name: playerName,
              connected: true,
              joinedAt: serverNow(),
              points: 0,
              wins: 0,
              eliminated: false
            }
          },
          game: null
        };
      }, { applyLocally: false });

      created = result.committed;
    }

    if(!created){
      throw new Error('No se pudo generar un código. Probá otra vez.');
    }

    roomCode = code;
    screen = 'lobby';
    localMessage = 'Sala creada. Compartí el código con tus amigos.';

    await onDisconnect(
      ref(db, `rooms/${code}/players/${uid}/connected`)
    ).set(false);

    attachRoomListener();
  }catch(e){
    showMessage('Error al crear la sala: ' + e.message);
  }finally{
    busy = false;
    render();
  }
}

async function joinRoom(){
  const input = $('#online-code');
  const code = (input?.value || '').trim().toUpperCase();

  if(!/^[A-HJ-NP-Z2-9]{6}$/.test(code)){
    showMessage('Ingresá un código válido de 6 caracteres.');
    return;
  }

  if(busy) return;

  busy = true;
  render();

  try{
    await ensureAuth();

    const r = ref(db, `rooms/${code}`);
    const roomSnapshot = await get(r);
    const existingRoom = roomSnapshot.val();

    if(!existingRoom){
      throw new Error('La sala no existe. Revisá el código.');
    }

    if(existingRoom.status !== 'lobby'){
      throw new Error('La partida ya empezó o terminó.');
    }

    const playersRef = ref(db, `rooms/${code}/players`);

    const result = await runTransaction(playersRef, current => {
      current = current || {};

      if(current[uid]){
        current[uid].connected = true;
        current[uid].name = playerName;
        return current;
      }

      if(Object.keys(current).length >= 8){
        return;
      }

      current[uid] = {
        uid,
        name: playerName,
        connected: true,
        joinedAt: serverNow(),
        points: 0,
        wins: 0,
        eliminated: false
      };

      return current;
    }, { applyLocally: false });

    if(!result.committed){
      const latest = await get(playersRef);
      const players = latest.val() || {};

      if(Object.keys(players).length >= 8){
        throw new Error('La sala está completa. Máximo 8 jugadores.');
      }

      throw new Error('Firebase no confirmó el ingreso.');
    }

    if(!result.snapshot.val()?.[uid]){
      throw new Error('Firebase no guardó tu jugador en la sala.');
    }

    roomCode = code;
    screen = 'lobby';
    localMessage = 'Te uniste a la sala.';

    await onDisconnect(
      ref(db, `rooms/${code}/players/${uid}/connected`)
    ).set(false);

    await update(
      ref(db, `rooms/${code}/players/${uid}`),
      { connected: true, name: playerName }
    );

    attachRoomListener();
  }catch(e){
    console.error('Error al ingresar:', e);
    let message = e.message || 'Error desconocido.';
    if(e.code === 'PERMISSION_DENIED'){
      message = 'Firebase rechazó la escritura. Revisá las reglas.';
    }
    showMessage('No se pudo entrar: ' + message);
  }finally{
    busy = false;
    render();
  }
}

function sortedPlayers(data = roomData){
  return Object.values(data?.players || {})
    .sort((a,b) => (a.joinedAt || 0) - (b.joinedAt || 0));
}

function activePlayers(game){
  return (game.order || []).filter(id =>
    game.players?.[id] && !game.players[id].eliminated
  );
}

async function startOnlineGame(){
  if(busy || !roomData || roomData.hostUid !== uid) return;

  busy = true;
  render();

  try{
    await ensureAuth();

    const result = await runTransaction(roomRef(), current => {
      if(
        !current ||
        current.hostUid !== uid ||
        current.status !== 'lobby'
      ){
        return;
      }

      const ids = Object.values(current.players || {})
        .sort((a,b) => (a.joinedAt || 0) - (b.joinedAt || 0))
        .map(p => p.uid);

      if(ids.length < 2) return;

      const settings = current.settings || getLocalSettings();
      const seconds = availableTimes.includes(Number(settings.seconds))
        ? Number(settings.seconds)
        : DEFAULT_TURN_SECONDS;

      const categories = Array.isArray(settings.categories) &&
        settings.categories.length
          ? settings.categories
          : defaultCategories;

      const now = serverNow();

      const game = {
        round: 1,
        turnIndex: 0,
        currentUid: ids[0],
        turnId: 1,
        used: [],
        category: categories[Math.floor(Math.random() * categories.length)],
        startedAt: now,
        deadline: now + seconds * 1000,
        seconds,
        gameType: settings.gameType || 'clasico',
        order: ids,
        players: {},
        status: 'playing',
        roundWins: {},
        message: '¡Comienza la partida!'
      };

      ids.forEach(id => {
        const p = current.players[id];
        game.players[id] = {
          name: p.name,
          points: 0,
          wins: 0,
          eliminated: false
        };
      });

      return {
        ...current,
        status: 'playing',
        game
      };
    }, { applyLocally: false });

    if(!result.committed){
      throw new Error(
        'No se pudo iniciar. Verificá que haya al menos 2 jugadores y que la sala siga esperando.'
      );
    }
  }catch(e){
    showMessage('No se pudo iniciar la partida: ' + e.message);
  }finally{
    busy = false;
    render();
  }
}

async function advanceLetter(letter){
  if(!roomData?.game || busy) return;

  const gameAtClick = roomData.game;
  if(
    gameAtClick.status !== 'playing' ||
    gameAtClick.currentUid !== uid ||
    gameAtClick.players?.[uid]?.eliminated ||
    (gameAtClick.used || []).includes(letter)
  ){
    return;
  }

  busy = true;
  localMessage = '';
  render();

  try{
    await ensureAuth();

    const gref = ref(db, `rooms/${roomCode}/game`);
    const expectedTurnId = gameAtClick.turnId;

    const result = await runTransaction(gref, g => {
      if(!g) return;

      const deadline = Number(g.deadline);
      const now = serverNow();

      if(
        g.status !== 'playing' ||
        g.currentUid !== uid ||
        g.turnId !== expectedTurnId ||
        g.players?.[uid]?.eliminated ||
        !deadline ||
        now > deadline + TURN_GRACE_MS ||
        (g.used || []).includes(letter)
      ){
        return;
      }

      const used = Array.isArray(g.used) ? [...g.used] : [];
      used.push(letter);

      const players = { ...(g.players || {}) };
      const me = { ...(players[uid] || {}) };

      if(g.gameType === 'puntos'){
        me.points = (Number(me.points) || 0) + 1;
      }
      players[uid] = me;

      const active = (g.order || []).filter(id =>
        players[id] && !players[id].eliminated
      );
      if(!active.length) return;

      const idx = active.indexOf(uid);
      const next = active[(idx >= 0 ? idx + 1 : 0) % active.length];

      const nextUsed = used.length >= letters.length ? [] : used;
      const seconds = getTurnSeconds(g);

      return {
        ...g,
        used: nextUsed,
        players,
        currentUid: next,
        turnId: (Number(g.turnId) || 0) + 1,
        seconds,
        deadline: now + seconds * 1000,
        message: `${me.name || 'Jugador'} eligió ${letter}.`
      };
    }, { applyLocally: false });

    if(!result.committed){
      localMessage = 'No se pudo registrar la letra (cambió el turno o venció el tiempo).';
    }
  }catch(e){
    localMessage = 'No se pudo registrar la letra: ' + e.message;
  }finally{
    busy = false;
    render();
    updateCountdown();
  }
}

// Solamente el anfitrión procesa los vencimientos.
async function checkTurnTimeout(){
  const g = roomData?.game;

  if(
    timeoutBusy ||
    !g ||
    g.status !== 'playing' ||
    !g.deadline ||
    roomData?.hostUid !== uid ||
    serverNow() <= Number(g.deadline) + TURN_GRACE_MS
  ){
    return;
  }

  timeoutBusy = true;

  const turnId = g.turnId;
  const expiredUid = g.currentUid;
  const deadlineSnapshot = Number(g.deadline);

  try{
    const result = await runTransaction(
      ref(db, `rooms/${roomCode}/game`),
      current => {
        if(
          !current ||
          current.status !== 'playing' ||
          current.turnId !== turnId ||
          current.currentUid !== expiredUid ||
          Number(current.deadline) !== deadlineSnapshot ||
          serverNow() <= Number(current.deadline) + TURN_GRACE_MS
        ){
          return;
        }

        if(current.players?.[expiredUid]){
          current.players[expiredUid].eliminated = true;
        }

        const active = activePlayers(current);

        current.message =
          `${current.players?.[expiredUid]?.name || 'Un jugador'} se quedó sin tiempo.`;

        if(active.length <= 1){
          current.status = 'roundEnd';
          current.winnerUid = active[0] || null;
          current.deadline = null;

          if(active[0]){
            current.players[active[0]].wins =
              (current.players[active[0]].wins || 0) + 1;
          }
        }else{
          const oldIndex = current.order.indexOf(expiredUid);
          let next = null;

          for(let i = 1; i <= current.order.length; i++){
            const candidate =
              current.order[(oldIndex + i) % current.order.length];

            if(active.includes(candidate)){
              next = candidate;
              break;
            }
          }

          const seconds = getTurnSeconds(current);

          current.currentUid = next;
          current.turnId = (current.turnId || 0) + 1;
          current.seconds = seconds;
          current.deadline = serverNow() + seconds * 1000;
        }

        return current;
      },
      { applyLocally: false }
    );

    if(result.committed){
      console.log('Vencimiento procesado:', expiredUid);
    }
  }catch(e){
    console.error('Error al controlar el tiempo:', e);
  }finally{
    timeoutBusy = false;
  }
}

async function nextOnlineRound(){
  if(
    busy ||
    !roomData ||
    roomData.hostUid !== uid ||
    !roomData.game
  ) return;

  busy = true;
  render();

  try{
    await ensureAuth();

    const categories = roomData.settings?.categories || defaultCategories;
    const category = categories[
      Math.floor(Math.random() * categories.length)
    ];

    const result = await runTransaction(
      ref(db, `rooms/${roomCode}/game`),
      current => {
        if(!current || current.status !== 'roundEnd') return;

        const players = {...current.players};
        Object.values(players).forEach(p => {
          p.eliminated = false;
        });

        const ids = current.order.filter(id =>
          roomData.players?.[id] && players[id]
        );

        if(ids.length < 2) return;

        const seconds = getTurnSeconds(current);
        const round = (current.round || 1) + 1;

        return {
          ...current,
          round,
          players,
          currentUid: ids[0],
          turnIndex: 0,
          turnId: (current.turnId || 0) + 1,
          used: [],
          category,
          seconds,
          deadline: serverNow() + seconds * 1000,
          status: 'playing',
          winnerUid: null,
          message: `Comienza la ronda ${round}.`
        };
      },
      { applyLocally: false }
    );

    if(!result.committed){
      throw new Error('No se pudo iniciar la siguiente ronda.');
    }
  }catch(e){
    showMessage('Error al iniciar la ronda: ' + e.message);
  }finally{
    busy = false;
    render();
  }
}

async function closeRoom(){
  if(roomData?.hostUid === uid){
    await remove(roomRef());
  }
  leaveRoom();
}

function leaveRoom(){
  stopListening();

  roomCode = null;
  roomData = null;
  screen = 'menu';
  localMessage = '';

  render();
}

function render(){
  if(!app) return;

  if(screen === 'menu'){
    app.innerHTML = `
      <div class="topline">
        <h1>BASTA</h1>
        <button class="secondary" id="online-exit">Volver</button>
      </div>

      <div class="panel">
        <h2>🌐 Jugar online</h2>
        <p>Creá una sala o entrá con el código de un amigo. Hasta 8 jugadores.</p>

        <label>Tu nombre</label>
        <input id="online-name" maxlength="14"
          value="${esc(playerName)}" placeholder="Tu nombre">

        <label for="online-seconds">Duración de cada turno</label>
        <select id="online-seconds" style="width:100%;margin:8px 0 14px;padding:12px">
          ${availableTimes.map(t => `
            <option value="${t}" ${selectedSeconds === t ? 'selected' : ''}>
              ${t} segundos
            </option>
          `).join('')}
        </select>

        <button class="big" id="online-create" ${busy ? 'disabled' : ''}>
          Crear sala
        </button>

        <h2>Unirse a una sala</h2>

        <input id="online-code" maxlength="6"
          placeholder="CÓDIGO DE 6 LETRAS"
          style="text-transform:uppercase;letter-spacing:4px;text-align:center">

        <button class="secondary" id="online-join"
          style="width:100%;margin-top:8px" ${busy ? 'disabled' : ''}>
          Entrar a la sala
        </button>
      </div>

      ${localMessage ? `<div class="notice">${esc(localMessage)}</div>` : ''}

      <p class="muted">La partida online necesita conexión a internet.</p>
    `;

  }else if(screen === 'lobby'){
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
        <p>${host
          ? 'Sos el anfitrión.'
          : 'Esperando a que el anfitrión inicie la partida.'}</p>

        <p>
          Modo: ${esc(roomData.settings?.gameType || 'clásico')}
          · Turno: ${roomData.settings?.seconds || DEFAULT_TURN_SECONDS}s
        </p>

        ${host
          ? `<button class="big" id="online-start"
              ${players.length < 2 || busy ? 'disabled' : ''}>
              Empezar partida
            </button>`
          : ''}
      </div>

      ${localMessage ? `<div class="notice">${esc(localMessage)}</div>` : ''}
    `;

  }else if(screen === 'playing' || screen === 'finished'){
    const g = roomData?.game || {};
    const players = sortedPlayers();
    const current = g.players?.[g.currentUid];
    const mine = g.currentUid === uid;
    const remain = getRemainingSeconds(g);
    const roundEnd = g.status === 'roundEnd';

    const ranking = (g.order || []).map(id => ({
      id,
      ...(g.players?.[id] || {})
    })).sort((a,b) =>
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
            <div class="pl ${gp.eliminated ? 'out' : ''}
              ${p.uid === g.currentUid ? 'cur' : ''}">
              <b>${esc(p.name)}</b>
              <span>${gp.points || 0} pts · 🏆 ${gp.wins || 0}</span>
            </div>
          `;
        }).join('')}
      </div>

      <p class="muted" style="text-align:center">
        Ronda ${g.round || 1} · ${esc(g.gameType || 'clásico')} · ${getTurnSeconds(g)}s/turno
      </p>

      <div class="card">${esc(g.category || 'Categoría')}</div>

      <button class="go run ${remain <= 3 ? 'hot' : ''}"
        style="font-size:56px">
        ${roundEnd
          ? '🏁'
          : `<span id="online-countdown">${remain}</span>`}
      </button>

      <p class="msg">
        ${roundEnd
          ? `¡${esc(g.players?.[g.winnerUid]?.name || 'Nadie')} gana la ronda!`
          : mine
            ? '¡Tu turno! Decí una palabra y tocá una letra.'
            : `Turno de ${esc(current?.name || 'otro jugador')}`}
      </p>

      <div class="keys">
        ${letters.map(l => `
          <button class="key ${(g.used || []).includes(l) ? 'used' : ''}"
            data-online-letter="${l}"
            ${(mine && !roundEnd && !(g.used || []).includes(l) && !busy) ? '' : 'disabled'}>
            ${l}
          </button>
        `).join('')}
      </div>

      ${roundEnd ? `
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

          ${roomData.hostUid === uid
            ? `<button class="big" id="online-next" ${busy ? 'disabled' : ''}>Siguiente ronda</button>`
            : ''}
        </div>
      ` : ''}

      ${g.message ? `<div class="notice">${esc(g.message)}</div>` : ''}
      ${localMessage ? `<div class="notice">${esc(localMessage)}</div>` : ''}
    `;
  }
}

function attach(){
  app = document.querySelector('#app');
  if(!app) return;

  subscribeServerClock();

  const inject = () => {
    if(!app.querySelector('#online-open') && app.querySelector('#play')){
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
    if(!b) return;

    if(b.id === 'online-open'){
      mainMenuHTML = app.innerHTML;
      selectedSeconds = DEFAULT_TURN_SECONDS;
      screen = 'menu';
      localMessage = '';
      render();

    }else if(b.id === 'online-exit'){
      restoreMainMenu();

    }else if(b.id === 'online-create'){
      playerName = ($('#online-name')?.value || '').trim() || 'Jugador';
      selectedSeconds = Number($('#online-seconds')?.value) || DEFAULT_TURN_SECONDS;
      await createRoom();

    }else if(b.id === 'online-join'){
      playerName = ($('#online-name')?.value || playerName).trim() || 'Jugador';
      await joinRoom();

    }else if(b.id === 'online-copy'){
      try{
        await navigator.clipboard.writeText(roomCode);
        showMessage('Código copiado.');
      }catch{
        showMessage('Tu código es ' + roomCode);
      }

    }else if(b.id === 'online-leave'){
      leaveRoom();

    }else if(b.id === 'online-start'){
      await startOnlineGame();

    }else if(b.dataset.onlineLetter){
      await advanceLetter(b.dataset.onlineLetter);

    }else if(b.id === 'online-next'){
      await nextOnlineRound();
    }
  });
}

if(document.readyState === 'loading'){
  document.addEventListener('DOMContentLoaded', attach);
}else{
  attach();
}