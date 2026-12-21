// 입력 칸 위에 사는 크루. 지금 하는 일을 동작으로 보여 준다. 그림은 PixelCrew 의 crew-art.js 를 그대로 쓴다.
const Crew = (() => {
  const six = (name, n) => Array.from({ length: 6 }, (_, i) => [`${name}${i + 1}`, n]);
  // [그림, 길이(24fps 틱)]. 길이는 PixelCrew 와 같다
  const MOVES = {
    stand: [['stand', 70], ['blink', 3], ['stand', 48], ['blink', 3]],
    coffee: [['coffee1', 18], ['coffee2', 6], ['coffee3', 8], ['coffee4', 16], ['coffee5', 14], ['coffee6', 18]],
    sleep: [['sleep5', 30], ['sleep6', 30]],
    type: six('type', 3),
    search: six('search', 5),
    flag: six('flag', 3),
    stuck: six('stuck', 4),
    wave: six('wave', 4),
    hammer: six('hammer', 4),
    bell: six('bell', 4),
  };
  const TICK = 1000 / 24;
  const SCALE = 2;
  const canvas = document.getElementById('crew');
  canvas.width = 48;
  canvas.height = 49;
  const g = canvas.getContext('2d');
  const color = Object.fromEntries([...CREW_ART.keys].map((k, i) => [k, CREW_ART.palette[i]?.[0]]));
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  let move = '';
  let timer;
  let rest;

  function draw(name) {
    const rows = CREW_ART.frames[name];
    const x0 = 23 - CREW_ART.anchor[name];
    const y0 = canvas.height - rows.length;
    g.clearRect(0, 0, canvas.width, canvas.height);
    rows.forEach((row, y) => [...row].forEach((k, x) => {
      if (k === '.') return;
      g.fillStyle = color[k];
      g.fillRect(x0 + x, y0 + y, 1, 1);
    }));
  }

  function play(next) {
    if (next === move) return;
    move = next;
    clearTimeout(timer);
    const seq = MOVES[next];
    let i = 0;
    const step = () => {
      draw(seq[i][0]);
      if (still.matches) return;
      timer = setTimeout(step, seq[i][1] * TICK);
      i = (i + 1) % seq.length;
    };
    step();
  }

  /** 일이 없으면 서 있다가 커피를 마시고, 오래 쉬면 잔다 */
  function idle() {
    play('stand');
    rest = setTimeout(() => {
      play('coffee');
      rest = setTimeout(() => play('sleep'), 60_000);
    }, 12_000);
  }

  return {
    SCALE,
    set(next, forMs) {
      clearTimeout(rest);
      if (next === 'idle') return idle();
      play(next);
      if (forMs) rest = setTimeout(idle, forMs);
    },
  };
})();
