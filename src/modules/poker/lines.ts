import { tl, type TL } from '../../core/util';

/* Poker table talk: street-level Thai trash talk (everyday swearing, no slurs) + UI strings. */

export const UI = {
  pot: tl('กองกลาง', 'Pot'),
  toCall: tl('ต้องตาม', 'To call'),
  stack: tl('ชิปคุณ', 'Your chips'),
  hand: tl('มือคุณ', 'Your hand'),
  fold: tl('หมอบ', 'Fold'),
  check: tl('เช็ค', 'Check'),
  call: tl('ตาม', 'Call'),
  bet: tl('ลง', 'Bet'),
  raise: tl('เพิ่มเป็น', 'Raise to'),
  allin: tl('หมดหน้าตัก', 'All-in'),
  peek: tl('ดูไพ่', 'Look at cards'),
  wait: tl('รอคนอื่น…', 'Waiting…'),
  yourTurn: tl('ตาคุณ', 'Your turn'),
  acts: {
    fold: tl('หมอบ', 'Fold'), check: tl('เช็ค', 'Check'), call: tl('ตาม', 'Call'), bet: tl('ลง', 'Bet'),
    raise: tl('เพิ่ม', 'Raise'), allin: tl('หมดหน้าตัก', 'All-in'), sb: tl('บลายด์เล็ก', 'Small blind'), bb: tl('บลายด์ใหญ่', 'Big blind'),
  } as Record<string, TL>,
  streets: { preflop: tl('ก่อนเปิดไพ่', 'Preflop'), flop: tl('ฟล็อป', 'Flop'), turn: tl('เทิร์น', 'Turn'), river: tl('ริเวอร์', 'River'), showdown: tl('เปิดไพ่', 'Showdown') } as Record<string, TL>,
};

export const NARR = {
  start: tl('คืนนั้น… กูเล่นโป๊กเกอร์โต๊ะเดียวกับเสี่ยตี๋', 'That night… I sat down at Sia Tee\'s poker table'),
  aces: tl('เอซคู่… ไพ่ที่ดีที่สุดในชีวิตกู', 'Pocket aces… the best cards of my life'),
  river: tl('ไพ่ใบสุดท้าย…', 'The last card…'),
  beat: tl('…ไพ่ใบเดียวในกองที่ชนะกูได้', '…the ONE card in the deck that beats me'),
  foldAgain: tl('แจกใหม่… คืนนี้หนีไม่ได้แล้ว', 'New deal… no running away tonight'),
  taken: tl('ไม่เล่น… ก็โดนเอาไปอยู่ดี', 'Didn\'t play… they took it anyway'),
};

const L = (th: string, en: string) => tl(th, en);
export const TALK = {
  bossRaise: [L('ตามมาสิ ไอ้หนู', 'Come on then, kid'), L('กล้าตามป่ะล่ะ', 'Got the guts to call?'), L('เงินแค่นี้ ขนมกู', 'That\'s pocket change to me')],
  bossCall: [L('ตาม จิ๊บๆ', 'Call. Peanuts.'), L('เห็นแล้ว ตาม', 'Seen it. Call.')],
  bossCheck: [L('เช็คไว้ก่อน… ไม่มีอะไรหรอก', 'Check… I\'ve got nothing, honest'), L('เอาเลย ลงมาเลย', 'Go on, bet it')],
  bossShove: [L('หมดหน้าตัก! สู้ไหมล่ะ!', 'All in! You gonna fight?!'), L('ทั้งหมดเลยไอ้น้อง', 'All of it, little brother')],
  bossWin: [L('โฟร์คิงว่ะ! ขอบใจที่มาเลี้ยง!', 'FOUR KINGS! Thanks for the donation!'), L('ริเวอร์รักกู ไอ้หนู', 'The river loves me, kid')],
  bossMockFold: [L('หมอบตั้งแต่ยังไม่เริ่ม? ไอ้ไก่!', 'Folding already? Chicken!'), L('แจกใหม่! คืนนี้มึงไม่ได้กลับง่ายๆ หรอก', 'Deal again! You\'re not leaving that easy')],
  bossTake: [L('ไม่เล่นก็จ่าย ค่าเสียเวลากู', 'Don\'t wanna play? Pay anyway. My time costs money'), L('ลูกน้อง! เก็บตังค์มัน!', 'Boys! Collect his money!')],
  npcFold: [L('หมอบ ไพ่ห่วยแตก', 'Fold. Trash cards.'), L('ไม่เอาด้วยแล้วโว้ย', 'I\'m out, damn it'), L('ไพ่แบบนี้ให้หมาเล่นเถอะ', 'Give cards like this to the dog')],
  npcCall: [L('ตาม! กลัวที่ไหน', 'Call! Who\'s scared?'), L('ป้าตาม', 'Auntie calls'), L('เอ้า ตามก็ตาม', 'Fine, I call')],
  npcRaise: [L('เพิ่ม! ใจถึงป่ะล่ะ', 'Raise! You got the nerve?'), L('ป้าเล่นมาตั้งแต่มึงยังไม่เกิด', 'Auntie\'s played since before you were born')],
  npcCheck: [L('เช็ค', 'Check'), L('ผ่าน', 'Pass')],
  heroBig: [L('ฟูลเฮาส์เอซ… รวยแน่กู', 'Aces full… I\'m rich'), L('คืนนี้กูเจ้าพ่อ', 'Tonight I\'m the boss')],
  crowdAww: [L('โห… ใบเดียวจริงๆ', 'Ooh… one card. Brutal.'), L('ซวยฉิบหาย', 'Unlucky as hell')],
};
