export const demoTiming = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>Cutroom · Demo planner</title>
<style>
*{box-sizing:border-box}
:root{background:#111214;color:#f4f1e9;font:15px/1.45 system-ui,-apple-system,sans-serif;--accent:#cefa79}
body{margin:0}
main{max-width:810px;margin:auto;padding:clamp(15px,4vw,38px)}
header,.rail,.player,.lengths,.scene,.scrub{display:flex;align-items:center;gap:10px}
header,.rail,.scrub{justify-content:space-between}
header{padding-bottom:21px;border-bottom:1px solid #34363a}
.brand{font-weight:780;letter-spacing:-.7px;font-size:20px}
.brand:before{content:"";display:inline-block;vertical-align:middle;width:17px;height:19px;margin-right:11px;transform:skew(-18deg);background:repeating-linear-gradient(90deg,#cefa79 0 4px,transparent 4px 6px)}
small,.tag,time,.clock{font:12px/1.3 ui-monospace,monospace;font-variant-numeric:tabular-nums}
.tag,.muted,small{color:#a5a8ad}
.tag{letter-spacing:1.3px;text-transform:uppercase;font-size:11px}
h1{font-size:clamp(25px,4.7vw,37px);letter-spacing:-1.3px;line-height:1.15;margin:0}
.rail{margin:24px 0 18px;flex-wrap:wrap}
button{background:none;border:none;cursor:pointer;color:inherit;min-height:44px;font:inherit}
button:focus-visible,input:focus-visible{outline:3px solid #87c9ff;outline-offset:3px}
.lengths{background:#24262a;border-radius:13px;padding:4px;gap:3px}
.lengths button{min-width:49px;border-radius:10px;font-size:14px;font-weight:650}
.lengths button[aria-pressed=true]{background:#e9e9e6;color:#131517}
.stage{background:#1c1e20;border:1px solid #333538;border-radius:19px;overflow:hidden}
.frame{isolation:isolate;position:relative;background:var(--accent);color:#13161c;padding:clamp(20px,4.5vw,36px);min-height:245px;display:flex;flex-direction:column;justify-content:space-between}
.frame:after{position:absolute;content:"";z-index:-1;right:-10px;top:0;bottom:0;width:45%;opacity:.22;background:repeating-radial-gradient(ellipse at 100% 17%,transparent 0 12px,#121414 13px 14px);mask-image:linear-gradient(90deg,transparent,#000)}
.frame .tag{color:inherit;font-weight:700}
h2{margin:20px 0 10px;font-size:clamp(34px,7vw,63px);max-width:13ch;letter-spacing:-.055em;line-height:.98;text-wrap:balance}
p{margin:0;max-width:34ch;font-weight:500;font-size:clamp(15px,2.7vw,19px)}
.transport{padding:16px 18px}
.player{justify-content:space-between;margin-bottom:10px}
#play{border-radius:11px;background:var(--accent);font-weight:740;color:#121417;min-width:104px}
#restart{color:#d1d2d6;font-size:14px}
.clock{margin-left:auto;font-size:13px;white-space:nowrap}
.timeline{display:flex;gap:3px;margin:9px 0 4px}
.timeline span{display:block;height:5px;border-radius:3px}
input{width:100%;accent-color:#f5f5f5;cursor:pointer;margin:0;display:block;height:26px}
#chapters{display:grid;gap:8px;margin:13px 0}
.scene{width:100%;padding:12px 13px;min-height:68px;border:1px solid #313338;border-radius:14px;background:#191b1e;text-align:left;gap:13px}
.scene[aria-pressed=true]{background:#25282a;border-color:var(--accent)}
.scene .n{display:grid;place-items:center;width:34px;height:34px;border-radius:50%;color:#171a1c;flex:none;font:650 13px ui-monospace,monospace}
.scene b{font-size:15px;line-height:1.3;display:block}
.scene small{font-size:12px;display:block;margin-top:4px}
.scene time{margin-left:auto;color:#d5d6da;white-space:nowrap}
aside{margin:24px 0 9px}
@media(max-width:480px){.rail{gap:15px;margin:18px 0 15px}.frame{min-height:215px}.lengths{width:100%}.lengths button{flex:1}.scene{gap:10px;padding:10px}.player{gap:6px}.clock{font-size:12px}.transport{padding:11px 13px}#play{min-width:84px}header{padding-bottom:15px}}
</style>
</head>
<body>
<main>
<header><div class="brand">Cutroom</div><span class="tag">Demo storyboard</span></header>
<div class="rail">
<h1>Plan your demo</h1>
<div class="lengths" role="group" aria-label="Total duration">
<button data-duration="15">15s</button><button data-duration="30" aria-pressed="true">30s</button><button data-duration="45">45s</button>
</div>
</div>
<section class="stage" aria-label="Storyboard preview">
<div class="frame" aria-live="polite">
<span class="tag" id="shot"></span>
<h2 id="line"></h2>
<p id="detail"></p>
</div>
<div class="transport">
<div class="player">
<button id="play">▶ Play</button>
<button id="restart">Restart</button>
<span class="clock" id="counter"></span>
</div>
<div class="timeline" aria-hidden="true"></div>
<input type="range" id="position" min="0" max="30" step="0.1" value="0" aria-label="Playback position">
<div class="scrub"><small>00:00</small><small id="end"></small></div>
</div>
</section>
<aside class="tag">Jump to a scene</aside>
<div id="chapters"></div>
</main>
<script>
'use strict'
const scenes=[
  ['The problem','Too many tabs.','Show the handoff: a chat answer, a file link, then a wall of code.','#ffb08e'],
  ['The interaction','Change it in chat.','Keep the preview open. Ask for a darker second scene and show it update in place.','#cefa79'],
  ['The result','Ready to share.','Play the revised demo, then flip back to compare the first version.','#b8b2ff']
]
const byId=id=>document.getElementById(id)
const choices=[...document.querySelectorAll('[data-duration]')]
let duration=30,position=0,playing=false,previous=-1,start=0,frame=0
const clock=s=>'00:'+String(Math.floor(s)).padStart(2,'0')
function cuts(){return [0,duration/5,duration*4/5,duration]}
const buttons=scenes.map((scene,i)=>{
  const button=document.createElement('button')
  button.className='scene'
  const n=document.createElement('span')
  n.className='n'
  n.textContent='0'+(i+1)
  n.style.background=scene[3]
  const group=document.createElement('span')
  const title=document.createElement('b')
  title.textContent=scene[0]
  group.append(title,document.createElement('small'))
  button.append(n,group,document.createElement('time'))
  button.onclick=()=>seek(cuts()[i])
  byId('chapters').append(button)
  const bar=document.createElement('span')
  bar.style.flex=String(i===1?3:1)
  bar.style.background=scene[3]
  document.querySelector('.timeline').append(bar)
  return button
})
function paint(){
  const c=cuts()
  const i=position<c[1]?0:position<c[2]?1:2
  byId('position').value=String(position)
  byId('counter').textContent=clock(position)+' / '+clock(duration)
  if(i!==previous){
    previous=i
    document.documentElement.style.setProperty('--accent',scenes[i][3])
    byId('shot').textContent='Scene 0'+(i+1)+' / 03 · '+scenes[i][0]
    byId('line').textContent=scenes[i][1]
    byId('detail').textContent=scenes[i][2]
    buttons.forEach((b,j)=>b.setAttribute('aria-pressed',String(i===j)))
  }
}
function stop(){
  cancelAnimationFrame(frame)
  playing=false
  byId('play').textContent=position>=duration?'↻ Replay':'▶ Play'
}
function seek(value){position=Math.max(0,Math.min(duration,value));stop();paint()}
function select(total){
  duration=total
  byId('position').max=String(total)
  byId('end').textContent=clock(total)
  const c=cuts()
  choices.forEach(b=>b.setAttribute('aria-pressed',String(Number(b.dataset.duration)===total)))
  buttons.forEach((b,i)=>{
    b.querySelector('small').textContent=clock(c[i])+' – '+clock(c[i+1])
    b.querySelector('time').textContent=(c[i+1]-c[i])+'s'
  })
  seek(0)
}
function tick(now){
  if(!playing)return
  position=Math.max(0,Math.min(duration,(now-start)/1000))
  paint()
  if(position>=duration)stop()
  else frame=requestAnimationFrame(tick)
}
byId('play').onclick=()=>{
  if(playing){stop();return}
  if(position>=duration)seek(0)
  start=performance.now()-position*1000
  playing=true
  byId('play').textContent='Ⅱ Pause'
  frame=requestAnimationFrame(tick)
}
byId('restart').onclick=()=>seek(0)
byId('position').oninput=e=>seek(Number(e.currentTarget.value))
choices.forEach(button=>button.onclick=()=>select(Number(button.dataset.duration)))
document.addEventListener('visibilitychange',()=>{if(document.hidden)stop()})
select(30)
</script>
</body>
</html>
`;
