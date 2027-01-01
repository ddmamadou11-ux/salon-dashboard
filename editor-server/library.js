'use strict';
// Editor server - R5 (doc 274): the library. Every transition, look, light and shot effect the editor can use, by name.
// Pure FFmpeg 6.1 (nothing to download or license). The same names are in V2·62 (js/library.js).

// ---------------------------------------------------------------- transitions: [seconds, FFmpeg xfade name]
// They need both shots: the last picture of the shot before and the start of this one
const X = {
  wipe_left: [0.4, 'wipeleft'], wipe_right: [0.4, 'wiperight'], wipe_up: [0.4, 'wipeup'], wipe_down: [0.4, 'wipedown'],
  corner_wipe: [0.45, 'wipetl'], corner_wipe_2: [0.45, 'wipebr'],
  push_left: [0.4, 'slideleft'], push_right: [0.4, 'slideright'], push_up: [0.4, 'slideup'], push_down: [0.4, 'slidedown'],
  cover_left: [0.4, 'coverleft'], cover_right: [0.4, 'coverright'], cover_up: [0.4, 'coverup'], cover_down: [0.4, 'coverdown'],
  reveal_left: [0.4, 'revealleft'], reveal_right: [0.4, 'revealright'], reveal_up: [0.4, 'revealup'], reveal_down: [0.4, 'revealdown'],
  soft_left: [0.5, 'smoothleft'], soft_right: [0.5, 'smoothright'], soft_up: [0.5, 'smoothup'], soft_down: [0.5, 'smoothdown'],
  diagonal: [0.5, 'diagtl'], diagonal_2: [0.5, 'diagbr'],
  doors: [0.5, 'vertopen'], doors_close: [0.5, 'vertclose'], elevator: [0.5, 'horzopen'], elevator_close: [0.5, 'horzclose'],
  slices: [0.45, 'hlslice'], slices_right: [0.45, 'hrslice'], slices_up: [0.45, 'vuslice'], slices_down: [0.45, 'vdslice'],
  wind: [0.45, 'hlwind'], wind_right: [0.45, 'hrwind'], wind_up: [0.45, 'vuwind'], wind_down: [0.45, 'vdwind'],
  clock: [0.55, 'radial'], circle_close: [0.45, 'circleclose'], circle_black: [0.6, 'circlecrop'], frame_black: [0.6, 'rectcrop'],
  pixels: [0.45, 'pixelize'], squeeze: [0.4, 'squeezeh'], squeeze_wide: [0.4, 'squeezev'], blur_slide: [0.45, 'hblur'],
  grey_fade: [0.55, 'fadegrays'], ghost: [0.5, 'distance'], fly_in: [0.45, 'zoomin'], sand: [0.5, 'dissolve'],
};
// shape transitions: [seconds, mask] - a small black and white picture is drawn (white = the new shot) and stretched over the frame; p runs 0 → 1
const U = '(X/W-0.5)', V = '((Y/H-0.5)*1.78)', D = `hypot(${U},${V})`;
const NOISE = '(0.5+0.17*sin(X/W*9+Y/H*13)+0.13*sin(X/W*23-Y/H*17+1.3)+0.1*sin(X/W*41+Y/H*37+4)+0.07*sin(X/W*83-Y/H*71+2)+0.03*sin(X/W*171+Y/H*151))';
const MASKS = {
  diamond: [0.5, (p) => `lt(abs(${U})+abs(${V}),1.45*${p})`],
  heart: [0.6, (p) => `st(1,3.2*pow(${p},1.6)+0.001);st(2,${U}/ld(1));st(3,-${V}/ld(1)+0.15);lt(pow(ld(2)*ld(2)+ld(3)*ld(3)-0.3,3)-ld(2)*ld(2)*pow(ld(3),3),0)`],
  star: [0.6, (p) => `st(1,abs(mod(atan2(${U},-${V})+12.566+0.6283,1.2566)-0.6283));lt(${D},3*pow(${p},1.8)*0.2645/(sin(ld(1))+0.45*sin(0.6283-ld(1))))`],
  blinds: [0.5, (p) => `lt(mod(X,W/8)/(W/8),${p})`],
  blinds_flat: [0.5, (p) => `lt(mod(Y,H/12)/(H/12),${p})`],
  checker: [0.55, (p) => `clip(${p}*2-mod(floor(X*6/W)+floor(Y*10/H),2),0,1)`],
  spiral: [0.6, (p) => `lt(mod(atan2(${V},${U})/6.2832+0.5+${D}*1.5,1),${p})`],
  zigzag: [0.45, (p) => `lt(X/W+0.07*abs(mod(Y/H*14,2)-1),${p}*1.09)`],
  ink: [0.65, (p) => `clip((${p}*1.4-(${D}*0.75+${NOISE}*0.45-0.2))/0.08,0,1)`],
  burn: [0.65, (p) => `lt(${NOISE},${p}*1.25-0.12)`],
  brush: [0.55, (p) => `clip((${p}*1.5-(X/W*0.75+0.25*mod(floor(Y*7/H)*0.37,1)+0.06*sin(Y/H*160)+0.05*sin(Y/H*70)))/0.05,0,1)`],
};
// warp transitions: [seconds, xfade expression] - both shots bend, drawn at half size (they last half a second). P runs 1 → 0
const T = '(1-P)', at = (s, x, y) => `if(eq(PLANE,0),${s}0(${x},${y}),if(eq(PLANE,1),${s}1(${x},${y}),${s}2(${x},${y})))`;
const WARPS = {
  ripple: [0.5, `st(1,0.03*sin(${D}*45-${T}*18)*sin(3.1416*${T}));(${at('a', `clip(X+ld(1)*W,0,W-1)`, `clip(Y+ld(1)*H,0,H-1)`)})*P+(${at('b', `clip(X+ld(1)*W,0,W-1)`, `clip(Y+ld(1)*H,0,H-1)`)})*(1-P)`],
  swirl: [0.55, `st(1,4*sin(3.1416*${T})*max(0,1-${D}/0.95));st(2,(${U}*cos(ld(1))-${V}*sin(ld(1))+0.5)*W);st(3,((${U}*sin(ld(1))+${V}*cos(ld(1)))/1.78+0.5)*H);st(4,clip(${T}*3-1,0,1));(${at('a', 'clip(ld(2),0,W-1)', 'clip(ld(3),0,H-1)')})*(1-ld(4))+(${at('b', 'clip(ld(2),0,W-1)', 'clip(ld(3),0,H-1)')})*ld(4)`],
  melt: [0.6, `st(1,max(0,${T}*1.75-0.7*(0.5+0.3*sin(floor(X*40/W)*2.4)+0.2*sin(floor(X*40/W)*5.7))));if(lt(Y/H,ld(1)),B,${at('a', 'X', 'clip(Y-ld(1)*H,0,H-1)')})`],
  tv_off: [0.5, `if(gt(P,0.5),if(lt(abs(Y/H-0.5),max(0.004,(P-0.5))),${at('a', 'X', `clip((Y-H/2)/max(0.008,2*(P-0.5))+H/2,0,H-1)`)},if(eq(PLANE,0),16,128)),if(lt(abs(Y/H-0.5),max(0.004,0.5-P)),${at('b', 'X', `clip((Y-H/2)/max(0.008,2*(0.5-P))+H/2,0,H-1)`)},if(eq(PLANE,0),16,128)))`],
  flip: [0.5, `if(gt(P,0.5),st(1,max(0.02,2*(P-0.5)));if(lt(abs(${U}),ld(1)/2),${at('a', '((X/W-0.5)/ld(1)+0.5)*W', 'Y')},if(eq(PLANE,0),16,128)),st(1,max(0.02,2*(0.5-P)));if(lt(abs(${U}),ld(1)/2),${at('b', '((X/W-0.5)/ld(1)+0.5)*W', 'Y')},if(eq(PLANE,0),16,128)))`],
};
// the FFmpeg graph of a transition that needs both shots: [o] = the old shot, [n] = the new one (both td seconds long), out = [v]
function graph(kind, td, W, H) {
  const S = 'setpts=PTS-STARTPTS,fps=30,format=yuv420p,setsar=1,settb=1/30';
  if (X[kind]) return { fc: `[o]${S}[a];[n]${S}[b];[a][b]xfade=transition=${X[kind][1]}:duration=${td}:offset=0,setsar=1` };
  if (WARPS[kind]) { const h = `scale=${W / 2}:${H / 2},`; return { one: true, fc: `[o]${h}${S}[a];[n]${h}${S}[b];[a][b]xfade=transition=custom:expr='${WARPS[kind][1]}':duration=${td}:offset=0,scale=${W}:${H}:flags=bicubic,setsar=1` }; }
  if (MASKS[kind]) {
    const m = MASKS[kind][1](`min(1,T/${td})`), w = Math.round(W / 8) * 2, h = Math.round(H / 8) * 2, G = 'setpts=PTS-STARTPTS,fps=30,format=gbrp,setsar=1,settb=1/30';
    const mk = `color=c=black:s=${w}x${h}:r=30:d=${td + 0.1},format=gray,geq=lum='255*(${m})',scale=${W}:${H}:flags=bilinear,format=gbrp,settb=1/30`;
    if (kind === 'burn') return { fc: `[o]${G}[a];[n]${G}[b];${mk},split=2[m][m2];[m2]lutrgb=r='255*between(val,14,241)':g='120*between(val,14,241)':b='20*between(val,14,241)',gblur=sigma=9,lutrgb=r='min(255,val*2.4)':g='min(255,val*2.2)':b=val[e];[a][b][m]maskedmerge[c];[c][e]blend=all_mode=screen:shortest=1,format=yuv420p,setsar=1` };
    return { fc: `[o]${G}[a];[n]${G}[b];${mk}[m];[a][b][m]maskedmerge,format=yuv420p,setsar=1` };
  }
  return null;
}
// transitions made inside the two shots themselves: [seconds, into(E, on), out(E, on)] where E goes 1 → 0 after the cut and 0 → 1 before it
const IN = {
  whip_up: [0.14, (E, on) => [`avgblur=sizeX=1:sizeY=110:${on}`], (E, on) => [`avgblur=sizeX=1:sizeY=110:${on}`]],
  blur: [0.3, (E, on) => [`gblur=sigma=18:${on}`], (E, on) => [`gblur=sigma=18:${on}`]],
  rgb_split: [0.22, (E, on) => [`rgbashift=rh=-34:bh=34:${on}`], (E, on) => [`rgbashift=rh=-34:bh=34:${on}`]],
  pink_flash: [0.35, (E, on, td) => [`fade=t=in:st=0:d=${td}:color=0xFF3CA0`], () => []],
  red_flash: [0.35, (E, on, td) => [`fade=t=in:st=0:d=${td}:color=0xE01020`], () => []],
  gold_flash: [0.4, (E, on, td) => [`fade=t=in:st=0:d=${td}:color=0xFFC850`], () => []],
  camera_shutter: [0.36, (E, on, td) => [`eq=brightness='-1*lt(mod(t,0.12),0.045)*lt(t,${td})':eval=frame`], () => []],
  overexpose: [0.4, (E) => [`eq=brightness='0.75*(${E})':contrast='1+0.5*(${E})':eval=frame`], (E) => [`eq=brightness='0.75*(${E})':contrast='1+0.5*(${E})':eval=frame`]],
  negative: [0.16, (E, on) => [`negate=${on}`], () => []],
};

// ---------------------------------------------------------------- looks: the colour of the whole video
const gray = (r, g, b) => `colorchannelmixer=rr=${r}:rg=${g}:rb=${b}:gr=${r}:gg=${g}:gb=${b}:br=${r}:bg=${g}:bb=${b}`;
const grain = (n, op, W, H, i = 'x') => `format=gbrp[g${i}a];color=c=0x808080:s=${W / 2}x${H / 2}:r=30,format=gray,noise=alls=${n}:allf=t,gblur=sigma=0.55,scale=${W}:${H}:flags=bicubic,format=gbrp[g${i}b];[g${i}a][g${i}b]blend=all_mode=softlight:all_opacity=${op}:shortest=1`;
const bloom = (op, sig, from, W, H, i = 'x') => `format=gbrp,split=2[b${i}a][b${i}b];[b${i}b]curves=all='0/0 ${from}/0 0.88/0.65 1/1',scale=${Math.round(W / 8) * 2}:${Math.round(H / 8) * 2},gblur=sigma=${sig},scale=${W}:${H}:flags=bicubic[b${i}c];[b${i}a][b${i}c]blend=all_mode=screen:all_opacity=${op}`;
const LOOKS = {
  film_1999: (W, H) => `${gray(0.5, 0.42, 0.08)},gblur=sigma=0.7,curves=all='0/0.028 0.12/0.095 0.3/0.3 0.5/0.55 0.72/0.8 0.88/0.92 1/0.975',${bloom(0.22, 9, 0.6, W, H)},${grain(42, 0.75, W, H)},eq=brightness='0.007*sin(t*21)+0.005*sin(t*37)':eval=frame,vignette=angle=PI/6.5`,
  noir: () => `${gray(0.52, 0.42, 0.06)},curves=all='0/0 0.12/0.1 0.35/0.36 0.65/0.76 1/1',vignette=angle=PI/5.2`,
  silver: () => `${gray(0.4, 0.5, 0.1)},curves=all='0/0.06 0.5/0.56 1/0.98',colorbalance=bs=0.03:bm=0.02`,
  sepia: () => `${gray(0.42, 0.5, 0.08)},colorbalance=rs=0.09:bs=-0.12:rm=0.1:gm=0.02:bm=-0.12:rh=0.05:bh=-0.09,eq=contrast=1.04`,
  super8: (W, H) => `curves=r='0/0.06 0.5/0.57 1/1':g='0/0.04 0.5/0.5 1/0.95':b='0/0.09 0.5/0.42 1/0.82',eq=saturation=0.9,gblur=sigma=0.9,${grain(48, 0.7, W, H)},eq=brightness='0.014*sin(t*23)+0.01*sin(t*41)':eval=frame,vignette=angle=PI/4.8`,
  vhs: (W, H) => `eq=saturation=1.35:contrast=0.93:brightness=0.02,chromashift=cbh=7:crh=-7,rgbashift=rh=3:bh=-3,avgblur=sizeX=2:sizeY=1,noise=alls=16:allf=t,drawgrid=w=${W}:h=4:t=1:c=black@0.16`,
  polaroid: () => "curves=r='0/0.1 0.5/0.56 1/0.97':g='0/0.08 0.5/0.52 1/0.95':b='0/0.14 0.5/0.48 1/0.86',eq=saturation=0.88:contrast=0.96,vignette=angle=PI/6",
  seventies: () => "curves=r='0/0.07 0.5/0.6 1/1':g='0/0.04 0.5/0.51 1/0.94':b='0/0.03 0.5/0.38 1/0.78',eq=saturation=1.05,vignette=angle=PI/6",
  eighties: () => 'colorbalance=rs=0.02:gs=-0.01:bs=0.12:rm=0.03:gm=-0.02:bm=0.05:rh=0.04:bh=0.03,eq=saturation=1.15:contrast=1.05:gamma=1.05',
  nineties: (W, H) => `curves=r='0/0.05 0.5/0.53 1/0.98':g='0/0.05 0.5/0.52 1/0.97':b='0/0.07 0.5/0.48 1/0.92',eq=saturation=0.92:contrast=1.05,${grain(30, 0.5, W, H)}`,
  y2k: (W, H) => `eq=saturation=1.22:contrast=1.1:brightness=0.03,colorbalance=bs=0.07:bm=0.05:bh=0.04,${bloom(0.25, 8, 0.6, W, H)}`,
  teal_orange: () => 'colorbalance=rs=-0.09:gs=0.02:bs=0.1:rm=0.06:bm=-0.06:rh=0.09:gh=0.02:bh=-0.09,eq=saturation=1.14:contrast=1.08',
  cinema: () => "curves=all='0/0.02 0.25/0.2 0.6/0.63 1/0.96',colorbalance=rs=-0.04:bs=0.05:rh=0.05:bh=-0.05,eq=saturation=0.95",
  bleach: () => "eq=saturation=0.5:contrast=1.14,curves=all='0/0 0.2/0.2 0.45/0.48 0.75/0.82 1/1'",
  matte: () => "curves=all='0/0.1 0.35/0.36 0.7/0.72 1/0.92',eq=saturation=0.86",
  faded: () => "curves=all='0/0.14 0.5/0.55 1/0.9',eq=saturation=0.7,colorbalance=rs=0.02:bs=0.03",
  pastel: () => "curves=all='0/0.12 0.5/0.62 1/1',eq=saturation=0.78,colorbalance=rm=0.04:bm=0.04",
  dreamy: (W, H) => `eq=brightness=0.03:saturation=1.02,colorbalance=rm=0.03:bm=0.02,${bloom(0.5, 14, 0.4, W, H)}`,
  clean_white: () => "curves=all='0/0.01 0.4/0.43 0.75/0.79 1/0.97',eq=saturation=1.03,colorbalance=bh=0.02",
  luxury: () => "curves=all='0/0 0.25/0.18 0.6/0.62 1/0.98',colorbalance=rs=0.03:bs=-0.03:rm=0.05:gm=0.02:bm=-0.05:rh=0.05:gh=0.02:bh=-0.06,eq=saturation=1.02,vignette=angle=PI/6",
  sunset: () => 'colorbalance=rs=0.1:bs=0.02:rm=0.12:gm=0.01:bm=-0.09:rh=0.1:gh=0.01:bh=-0.13,eq=saturation=1.2',
  autumn: () => 'colorbalance=rm=0.09:gm=0.01:bm=-0.09:rs=0.04:bs=-0.05,hue=h=-4,eq=saturation=1.08:contrast=1.03',
  tropical: () => 'eq=saturation=1.42:contrast=1.06:brightness=0.02,colorbalance=gm=0.02:bh=0.04',
  winter: () => 'colorbalance=rs=-0.04:bs=0.07:rm=-0.05:bm=0.07:bh=0.05,eq=saturation=0.8:brightness=0.03:contrast=1.03',
  moonlight: () => "curves=all='0/0 0.5/0.36 1/0.82',colorbalance=rs=-0.08:bs=0.14:rm=-0.1:gm=-0.01:bm=0.14,eq=saturation=0.7,vignette=angle=PI/5",
  neon_night: (W, H) => `colorbalance=rs=-0.02:gs=-0.02:bs=0.14:rm=0.01:gm=-0.01:bm=0.06:rh=-0.03:gh=0.03:bh=0.06,vibrance=intensity=0.35:rbal=0.3:bbal=1.6,eq=contrast=1.06:gamma=1.06,${bloom(0.32, 9, 0.5, W, H)}`,
  cyberpunk: () => 'colorbalance=rs=0.02:gs=-0.05:bs=0.17:rm=0.02:gm=-0.01:bm=0.08:rh=-0.12:gh=0.05:bh=0.1,vibrance=intensity=0.3:rbal=0.3:bbal=1.6,eq=contrast=1.07:gamma=1.05',
  matrix: () => 'colorbalance=rs=-0.08:gs=0.08:bs=-0.06:rm=-0.07:gm=0.08:bm=-0.05,eq=saturation=0.72:contrast=1.14',
  cross_process: () => "curves=r='0/0 0.25/0.16 0.7/0.82 1/1':g='0/0.02 0.5/0.55 1/0.98':b='0/0.16 0.5/0.5 1/0.8',eq=saturation=1.15",
  pink_dream: (W, H) => `colorbalance=rs=0.07:bs=0.06:rm=0.08:gm=-0.03:bm=0.05:rh=0.05:bh=0.03,eq=saturation=1.08,${bloom(0.3, 11, 0.5, W, H)}`,
  hdr: () => "curves=all='0/0.02 0.2/0.27 0.5/0.55 0.8/0.78 1/0.97',unsharp=9:9:0.9,eq=saturation=1.25",
  comic: () => 'eq=saturation=1.25:contrast=1.08:gamma=1.15,lutyuv=y=floor(val/26)*26+13,unsharp=7:7:1.4',
};

// ---------------------------------------------------------------- lighting: a light that is added to a shot (t = seconds in the shot, d = its length)
// a light is painted small, then laid over with "screen" (adds light, never darkens)
let uid = 0;
const paint = (W, H, r, g, b, op = 1, mode = 'screen') => { const i = 'l' + (uid = (uid + 1) % 1e6);
  return `format=gbrp[${i}a];color=c=black:s=${Math.round(W / 16) * 2}x${Math.round(H / 16) * 2}:r=30,format=gbrp,geq=r='${r}':g='${g}':b='${b}',scale=${W}:${H}:flags=bicubic,format=gbrp[${i}b];[${i}a][${i}b]blend=all_mode=${mode}:all_opacity=${op}:shortest=1,format=yuv420p`; };
const u = '(X/W)', v = '(Y/H)';
const LIGHTS = {
  soft_glow: (W, H) => `${bloom(0.42, 13, 0.35, W, H, 'sg')},format=yuv420p`,
  golden_sun: (W, H) => paint(W, H, `clip(235*exp(-(pow(${u}-1,2)*1.6+pow(${v},2)*2.4)),0,255)`, `clip(150*exp(-(pow(${u}-1,2)*1.9+pow(${v},2)*2.8)),0,255)`, `clip(50*exp(-(pow(${u}-1,2)*2.4+pow(${v},2)*3.4)),0,255)`, 0.75),
  sunrise: (W, H, d) => `eq=brightness='-0.38*max(0,1-t/${Math.max(0.5, d * 0.75).toFixed(2)})':saturation='1+0.25*max(0,1-t/${Math.max(0.5, d * 0.75).toFixed(2)})':gamma_r='1+0.12*max(0,1-t/${Math.max(0.5, d * 0.75).toFixed(2)})':eval=frame`,
  light_sweep: (W, H, d) => paint(W, H, `255*exp(-pow((${u}+${v}*0.45-(-0.35+2.1*T/${d.toFixed(2)}))/0.09,2))`, `240*exp(-pow((${u}+${v}*0.45-(-0.35+2.1*T/${d.toFixed(2)}))/0.09,2))`, `205*exp(-pow((${u}+${v}*0.45-(-0.35+2.1*T/${d.toFixed(2)}))/0.09,2))`, 0.6),
  lens_flare: (W, H, d) => { const cx = `(0.15+0.7*T/${d.toFixed(2)})`, g = (x, y, s, a) => `${a}*exp(-(pow((${u}-${x})/${s},2)+pow((${v}-${y})*1.78/${s},2)))`; const f = (k1, k2, k3) => `clip(${g(cx, '0.16', 0.1, k1)}+${g(cx, '0.16', 0.35, k2)}+${g(`(1-${cx})`, '0.62', 0.09, k3)}+${g(`(0.5+(${cx}-0.5)*0.3)`, '0.4', 0.05, k3)}+${k2}*0.7*exp(-pow((${v}-0.16)/0.008,2))*exp(-pow((${u}-${cx})/0.45,2)),0,255)`; return paint(W, H, f(255, 120, 60), f(235, 80, 90), f(190, 40, 110), 0.85); },
  god_rays: (W, H) => paint(W, H, `clip(170*max(0,sin((atan2(${v}+0.12,${u}+0.08))*26+T*0.7)*0.5+0.5)*exp(-hypot(${u},${v})*1.5),0,255)`, `clip(145*max(0,sin((atan2(${v}+0.12,${u}+0.08))*26+T*0.7)*0.5+0.5)*exp(-hypot(${u},${v})*1.5),0,255)`, `clip(95*max(0,sin((atan2(${v}+0.12,${u}+0.08))*26+T*0.7)*0.5+0.5)*exp(-hypot(${u},${v})*1.6),0,255)`, 0.7),
  bokeh: (W, H) => { const c = [[0.12, 0.2, 0.05, 0], [0.8, 0.12, 0.07, 2], [0.9, 0.5, 0.045, 4], [0.2, 0.62, 0.06, 1], [0.66, 0.8, 0.05, 3], [0.42, 0.08, 0.04, 5], [0.05, 0.88, 0.065, 2.5]]; const f = (k) => 'clip(' + c.map(([x, y, s, p]) => `${k}*(0.55+0.45*sin(T*1.6+${p}))*(1-clip((hypot(${u}-${x}-0.02*sin(T*0.7+${p}),(${v}-${y})*1.78)-${s})/0.012,0,1))`).join('+') + ',0,255)'; return paint(W, H, f(150), f(115), f(60), 0.7); },
  spotlight: () => 'vignette=angle=PI/4.4:y0=h*0.47,eq=brightness=0.05:contrast=1.04',
  studio: (W, H) => paint(W, H, `120*exp(-(pow((${u}-0.5)/0.55,2)+pow((${v}-0.36)/0.45,2)))`, `118*exp(-(pow((${u}-0.5)/0.55,2)+pow((${v}-0.36)/0.45,2)))`, `112*exp(-(pow((${u}-0.5)/0.55,2)+pow((${v}-0.36)/0.45,2)))`, 0.28),
  window_blinds: (W, H) => paint(W, H, `255-120*(0.5+0.5*tanh(6*sin((${v}*1.78+${u}*0.35)*24)))`, `255-128*(0.5+0.5*tanh(6*sin((${v}*1.78+${u}*0.35)*24)))`, `250-135*(0.5+0.5*tanh(6*sin((${v}*1.78+${u}*0.35)*24)))`, 0.85, 'multiply'),
  candle: (W, H) => paint(W, H, `clip((150+30*sin(T*11)+22*sin(T*17+1))*exp(-(pow((${u}-0.5)/0.7,2)+pow((${v}-0.75)/0.6,2))),0,255)`, `clip((78+16*sin(T*11)+12*sin(T*17+1))*exp(-(pow((${u}-0.5)/0.6,2)+pow((${v}-0.75)/0.55,2))),0,255)`, '10', 0.7),
  neon_sides: (W, H) => paint(W, H, `clip(230*exp(-${u}*3.2)+30*exp(-(1-${u})*3.2),0,255)`, `clip(20*exp(-${u}*3.2)+110*exp(-(1-${u})*3.4),0,255)`, `clip(150*exp(-${u}*3.2)+255*exp(-(1-${u})*3.2),0,255)`, 0.72),
  party: (W, H) => paint(W, H, `clip(190*max(0,sin(T*4.2+${u}*3)),0,255)*0.9`, `clip(150*max(0,sin(T*4.2+2.1-${u}*3)),0,255)*0.8`, `clip(210*max(0,sin(T*4.2+4.2+${v}*2)),0,255)*0.9`, 0.5),
  police: (W, H) => paint(W, H, `230*gt(sin(T*14),0)*exp(-${u}*2.2)`, '0', `255*lte(sin(T*14),0)*exp(-(1-${u})*2.2)`, 0.75),
  paparazzi: () => "eq=brightness='0.55*(exp(-mod(t+0.05,0.55)*16))':contrast='1+0.3*(exp(-mod(t+0.05,0.55)*16))':eval=frame",
  lightning: (W, H, d) => { const a = (d * 0.3).toFixed(2), b = (d * 0.3 + 0.16).toFixed(2); return `eq=brightness='0.6*(gte(t,${a})*exp(-(t-${a})*20)+0.8*gte(t,${b})*exp(-(t-${b})*9))':gamma_b='1+0.7*(gte(t,${a})*exp(-(t-${a})*12))':eval=frame`; },
  rainbow: (W, H, d) => paint(W, H, `150*exp(-pow((${u}+${v}*0.6-(0.1+1.2*T/${d.toFixed(2)}))/0.12,2))`, `150*exp(-pow((${u}+${v}*0.6-(0.22+1.2*T/${d.toFixed(2)}))/0.12,2))`, `170*exp(-pow((${u}+${v}*0.6-(0.34+1.2*T/${d.toFixed(2)}))/0.12,2))`, 0.65),
  underwater: (W, H) => paint(W, H, '0', `clip(80*pow(0.5+0.5*sin(${u}*22+sin(${v}*18+T*2)*2+T*1.5),4),0,255)`, `clip(130*pow(0.5+0.5*sin(${u}*22+sin(${v}*18+T*2)*2+T*1.5),4),0,255)`, 0.6) + ',colorbalance=rm=-0.08:bm=0.1:bs=0.06',
};

// ---------------------------------------------------------------- shot effects
const SHOTFX = {
  mirror: (W, H) => `crop=${W / 2}:${H}:${W / 4}:0,split=2[ma][mb];[mb]hflip[mc];[ma][mc]hstack=inputs=2`,
  mosaic: (W, H) => `scale=${W / 2}:${H / 2},split=4[qa][qb][qc][qd];[qa][qb]hstack=inputs=2[qe];[qc][qd]hstack=inputs=2[qf];[qe][qf]vstack=inputs=2`,
  sharpen: () => 'unsharp=5:5:0.9',
  clean_picture: () => 'hqdn3d=3:2.5:5:4,unsharp=5:5:0.35',
  echo: () => "tmix=frames=6:weights='1 1 1.4 2 3 4'",
  light_trails: () => 'lagfun=decay=0.93',
  rgb_ghost: () => 'rgbashift=rh=-12:bh=12',
  tilt_shift: (W, H) => `split=2[ta][tb];[tb]gblur=sigma=12,format=yuva420p,geq=lum='p(X,Y)':cb='p(X,Y)':cr='p(X,Y)':a='255*clip((abs(Y/H-0.36)-0.24)/0.14,0,1)'[tc];[ta][tc]overlay=format=auto`,
  fisheye: (W, H) => `lenscorrection=k1=0.3:k2=0.1:i=bilinear,crop=iw*0.72:ih*0.72,scale=${W}:${H}:flags=bicubic`,
  sketch: () => "format=gray,split=2[ka][kb];[kb]negate,gblur=sigma=9[kc];[ka][kc]blend=all_mode=dodge,lutyuv=y='min(235,16+219*pow(val/235,5))',format=yuv420p",
  posterize: () => 'eq=gamma=1.15,lutyuv=y=floor(val/44)*44+22,eq=saturation=1.2',
  thermal: () => 'pseudocolor=preset=inferno',
  negative_shot: () => 'negate',
  old_tv: (W) => `eq=contrast=1.08:saturation=0.55:gamma=1.25,noise=alls=24:allf=t,drawgrid=w=${W}:h=6:t=2:c=black@0.2,vignette=angle=PI/5`,
};
module.exports = { X, MASKS, WARPS, IN, LOOKS, LIGHTS, SHOTFX, graph };
