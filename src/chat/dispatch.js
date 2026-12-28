'use strict';

// 칸마다의 메시지 대기열. 사용자가 보낸 메시지와 Agent Deck이 넣는 메시지(다른 에이전트의 작업 요청, 결과)를
// 한 줄로 세워, 한 번에 하나씩 드라이버에 넘긴다. 화면이 아니라 여기(main)에 두는 이유는,
// 화면이 모르는 메시지(에이전트끼리 주고받는 것)도 같은 순서 규칙을 따라야 하기 때문이다.
//
// 화면에 보내는 이벤트(드라이버 이벤트에 더해):
//   { type: 'user', id, text, images, origin }     이 메시지의 처리를 시작했다(말풍선으로 그린다)
//   { type: 'queued', id, text, images, cancellable, origin }  응답 중이라 대기시켰다
//   { type: 'dequeued', id }                       대기 중이던 것을 뺐다
//   { type: 'queue_cleared' }                      대기 중이던 것을 모두 버렸다
//   { type: 'turn', state: 'idle', continues: true }  턴은 끝났지만 대기하던 다음 메시지를 바로 보낸다
//
// 응답 중에 온 메시지를 다루는 방법은 두 가지다.
//   - Claude Code(direct): CLI에 바로 넘긴다. CLI가 지금 턴 안에서 읽거나 다음 턴으로 처리한다.
//   - 그 밖, 그리고 Agent Deck이 넣는 메시지: 여기서 들고 있다가 지금 턴이 끝나면 차례대로 보낸다.

function createDispatcher({ emit, deliver, interrupt, isDirectKind, prepare = null, hooks = {} }) {
  const panes = new Map(); // paneId -> { busy, queue, current, intercept, answer }
  let counter = 0;

  function stateOf(paneId) {
    let state = panes.get(paneId);
    if (!state) {
      state = { busy: false, queue: [], current: null, intercept: null, answer: '' };
      panes.set(paneId, state);
    }
    return state;
  }

  const call = (name, ...args) => {
    try {
      if (hooks[name]) hooks[name](...args);
    } catch {
      // 훅의 오류가 대화 진행을 막지 않게 한다
    }
  };

  function shown(item) {
    return { id: item.id, text: item.text, images: item.images, origin: item.origin || null };
  }

  function push(paneId, item) {
    deliver(paneId, item.text, item.images).catch((error) => {
      onEvent(paneId, { type: 'turn', state: 'idle', error: String((error && error.message) || error) });
    });
  }

  function start(paneId, item) {
    const state = stateOf(paneId);
    state.busy = true;
    state.current = item;
    state.answer = '';
    emit(paneId, { type: 'user', ...shown(item) });
    call('onStart', paneId, item);
    if (!prepare) {
      push(paneId, item);
      return;
    }
    // 보내기 전에 할 일(되돌리기 지점 찍기)이 끝난 뒤에 보낸다. 실패해도 보낸다.
    // 그 사이 칸이 닫혔거나 이 턴이 접혔으면 보내지 않는다(닫힌 칸의 대화가 다시 열리면 안 된다).
    Promise.resolve()
      .then(() => prepare(paneId, item))
      .catch(() => {})
      .then(() => {
        const now = panes.get(paneId);
        if (now && now.current === item) push(paneId, item);
      });
  }

  // 메시지를 보낸다. meta: { origin, collab } — Agent Deck이 넣는 메시지에만 붙는다.
  function send(paneId, text, images = [], meta = {}) {
    const state = stateOf(paneId);
    counter += 1;
    const item = { id: `m${Date.now().toString(36)}${counter}`, text, images, origin: meta.origin || null, collab: meta.collab || null, direct: false };
    if (!state.busy) {
      start(paneId, item);
      return { id: item.id, queued: false };
    }
    item.direct = !item.collab && isDirectKind(paneId);
    state.queue.push(item);
    emit(paneId, { type: 'queued', ...shown(item), cancellable: !item.direct });
    if (item.direct) push(paneId, item);
    return { id: item.id, queued: true };
  }

  function dropAll(paneId, state) {
    if (!state.queue.length) return;
    const dropped = state.queue;
    state.queue = [];
    emit(paneId, { type: 'queue_cleared' });
    call('onDropped', paneId, dropped);
  }

  // 드라이버가 낸 이벤트를 받아 대기열을 움직이고 화면으로 넘긴다.
  function onEvent(paneId, event) {
    const state = stateOf(paneId);
    if (event.type === 'assistant' && event.text) state.answer = event.text;
    if (event.type !== 'turn') {
      call('onEvent', paneId, event, state.current);
      emit(paneId, event);
      return;
    }
    if (event.state === 'running') {
      if (event.next) {
        // Claude Code가 받아 둔 메시지로 다음 턴을 시작했다.
        const index = state.queue.findIndex((item) => item.direct);
        if (index >= 0) {
          const [item] = state.queue.splice(index, 1);
          state.current = item;
          state.answer = '';
          emit(paneId, { type: 'user', ...shown(item) });
        }
      }
      state.busy = true;
      emit(paneId, event);
      return;
    }

    const finished = state.current;
    const answer = state.answer;
    state.busy = false;
    state.current = null;
    if (finished) call('onEnd', paneId, finished, { text: answer, error: event.error || '' });

    if (state.intercept) {
      // 끼어들기: 멈춘 것이 확인됐으니 고른 메시지를 바로 보낸다.
      // CLI에 미리 넘겨 둔 나머지는 멈춘 프로세스와 함께 사라졌으므로, 여기서 들고 있다가 차례대로 다시 보낸다.
      const item = state.intercept;
      state.intercept = null;
      for (const queued of state.queue) queued.direct = false;
      emit(paneId, { ...event, continues: true });
      start(paneId, item);
      return;
    }
    if (event.error) {
      dropAll(paneId, state);
      emit(paneId, event);
      return;
    }
    // CLI에 이미 넘긴 것 중 남은 것은 지금 턴 안에서 읽힌 것이다.
    for (const item of state.queue.filter((queued) => queued.direct)) emit(paneId, { type: 'user', ...shown(item) });
    state.queue = state.queue.filter((queued) => !queued.direct);
    const next = state.queue.shift();
    if (!next) {
      emit(paneId, event);
      return;
    }
    emit(paneId, { ...event, continues: true });
    start(paneId, next);
  }

  return {
    send,
    onEvent,
    isBusy: (paneId) => Boolean(panes.get(paneId) && panes.get(paneId).busy),
    // 지금 처리 중인 메시지(그 턴이 무엇 때문에 시작됐는지 알 때 쓴다)
    current: (paneId) => (panes.get(paneId) ? panes.get(paneId).current : null),
    // 대기 중인 메시지 하나를 뺀다(아직 CLI에 넘기지 않은 것만).
    cancel(paneId, id) {
      const state = stateOf(paneId);
      const index = state.queue.findIndex((item) => item.id === id && !item.direct);
      if (index < 0) return false;
      const [item] = state.queue.splice(index, 1);
      emit(paneId, { type: 'dequeued', id });
      call('onDropped', paneId, [item]);
      return true;
    },
    // 조건에 맞는 대기 메시지를 뺀다(Agent Deck이 넣은 것을 거둘 때).
    cancelWhere(paneId, match) {
      const state = stateOf(paneId);
      const dropped = state.queue.filter((item) => !item.direct && match(item));
      if (!dropped.length) return;
      state.queue = state.queue.filter((item) => !dropped.includes(item));
      for (const item of dropped) emit(paneId, { type: 'dequeued', id: item.id });
      call('onDropped', paneId, dropped);
    },
    // 끼어들기: 지금 답변을 멈추고 대기 중인 메시지 하나를 바로 보낸다.
    intercept(paneId, id) {
      const state = stateOf(paneId);
      const index = state.queue.findIndex((item) => item.id === id);
      if (index < 0 || state.intercept) return false;
      const [item] = state.queue.splice(index, 1);
      if (!state.busy) {
        start(paneId, item);
        return true;
      }
      state.intercept = item;
      interrupt(paneId);
      return true;
    },
    // 대화를 새로 열거나 칸을 닫을 때: 그 칸의 대기열을 비운다.
    reset(paneId) {
      const state = panes.get(paneId);
      if (!state) return;
      panes.delete(paneId);
      const dropped = [...(state.intercept ? [state.intercept] : []), ...state.queue];
      if (state.current) call('onEnd', paneId, state.current, { text: '', error: '대화가 닫혔습니다.' });
      if (dropped.length) call('onDropped', paneId, dropped);
    },
  };
}

module.exports = { createDispatcher };
