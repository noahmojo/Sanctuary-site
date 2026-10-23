// Animal chat engine: topic-based replies voiced by each animal's personality,
// personalized from admin fields (rescue story, favorite treat, best friend, quirk).
// Free to run. No external API calls.

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const cap = (s) => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
const clean = (s) => String(s || '').trim();
const endPunct = (s) => /[.!?)]$/.test(s) ? s : s + '.';

// "2y 8m" -> "2 and a half years", "11 months" stays, "3 years" stays
function spokenAge(raw) {
  const m = /^(\d+)y (\d+)m$/.exec(raw || '');
  if (!m) return raw;
  const y = +m[1], mo = +m[2];
  if (mo >= 9) return `almost ${y + 1} years`;
  if (mo >= 5) return `${y} and a half years`;
  return `${y} ${y === 1 ? 'year' : 'years'}`;
}

// ---------- Voice ----------

function getVoice(animal, ageCategory) {
  const cp = clean(animal.chatPersonality).toLowerCase();
  const has = (...words) => words.some(w => cp.includes(w));
  if (ageCategory === 'baby' || has('baby', 'cria', 'lamb', 'tiny')) return 'baby';
  if (has('shy', 'timid', 'nervous')) return 'shy';
  if (has('protective', 'guardian', 'matriarch', 'nurturing', 'watchful')) return 'protective';
  if (has('independent', 'stubborn', 'strong-willed', 'resilient')) return 'independent';
  if (ageCategory === 'senior' || has('wise', 'elder', 'senior', 'grandfather', 'grandmother', 'dignified')) return 'elder';
  if (has('playful', 'energetic', 'bouncy', 'excited', 'enthusiastic', 'silly')) return 'playful';
  if (has('curious', 'inquisitive', 'adventurous', 'explorer')) return 'curious';
  if (has('gentle', 'sweet', 'calm', 'soft', 'cuddl')) return 'gentle';
  return 'friendly';
}

const OPENERS = {
  baby: ['*wobbles over* ', '*tiny squeak* ', 'Ooh! ', '*blinks big eyes* ', ''],
  shy: ['*peeks out from behind the herd* ', '*quietly* ', 'Um... ', '*takes a careful step closer* ', ''],
  protective: ['*keeps one eye on the herd* ', 'Good question. ', '*stands tall* ', ''],
  independent: ['*flicks an ear* ', 'Hmph. ', '*looks up from grazing* ', ''],
  elder: ['*settles down slowly* ', 'Ah. ', 'Well now. ', '*chews thoughtfully* ', ''],
  playful: ['*bounces* ', 'Ooh ooh! ', '*spins in a circle* ', ''],
  curious: ['*sniffs your screen* ', 'Ooh, ', '*tilts head* ', ''],
  gentle: ['*leans in softly* ', 'Oh, ', '*blinks slowly* ', ''],
  friendly: ['', '']
};

function voiced(text, ctx) {
  const opener = Math.random() < 0.55 ? pick(OPENERS[ctx.voice]) : '';
  let out = opener ? opener + (/^[A-Z]/.test(text) || opener.endsWith('* ') ? text : cap(text)) : text;
  if (ctx.voice === 'playful' || ctx.voice === 'baby') out = out.replace(/\.$/, '!');
  return out;
}

// ---------- Topics ----------
// Each topic: label (button text, or null for no button), keywords for typed questions,
// and lines(ctx) returning variants. Personal topics use admin fields when present.

const TOPICS = {
  greet: {
    label: null,
    keys: [['hi', 3], ['hello', 3], ['hey', 3], ['howdy', 3], ['good morning', 3], ['good afternoon', 3], ['good evening', 3], ['yo', 2], ['sup', 2]],
    exactStart: true,
    lines: (c) => ({
      baby: [`Hi hi! I'm ${c.name}! I'm still little but I like making friends!`, `${c.act} Hello! Are you here to play?`, `Hi! I'm ${c.name}. Everything is new to me, including you!`],
      shy: [`Oh! Hi... I'm ${c.name}. I don't usually talk first, but you seem nice.`, `*hides a little* Hello. I'm ${c.name}.`, `H-hi. I'm ${c.name}. Thanks for being gentle.`],
      protective: [`Hello there. I'm ${c.name}. I keep an eye on everyone around here, and now you too.`, `Welcome. I'm ${c.name}. Any friend of the herd is a friend of mine.`],
      independent: [`Oh, hi. I'm ${c.name}. I don't come over for just anyone, so you should feel special.`, `Hey. ${c.name} here. What's on your mind?`],
      elder: [`Well hello, young one. I'm ${c.name}. Pull up a hay bale.`, `Ah, a visitor. I'm ${c.name}. I've been around a while, ask me anything.`],
      playful: [`HI! I'm ${c.name}! Want to hear something fun?`, `Hello hello! ${c.name} here, and I've got energy to spare!`],
      curious: [`Oh hi! I'm ${c.name}! Who are you? What's that thing you're holding?`, `Hello! I'm ${c.name}. I was just investigating a very interesting leaf.`],
      gentle: [`Hi there. I'm ${c.name}. I'm so glad you stopped by.`, `${c.act} Hello, friend. I'm ${c.name}.`],
      friendly: [`Hi! I'm ${c.name}! So happy you came to chat.`, `Hello! I'm ${c.name}, a ${c.breedLabel}. Ask me anything!`]
    }[c.voice])
  },

  howareyou: {
    label: null,
    keys: [['how are you', 5], ['how do you feel', 5], ['how is it going', 4], ['hows it going', 4], ['you doing ok', 4], ['how have you been', 4], ['are you happy', 4]],
    lines: (c) => [
      `I'm good! My belly is full and my ${c.herd} is close by. That's a great day for a ${c.sp}.`,
      `${c.act} Really happy. The sun is out and nobody is rushing me.`,
      c.treat ? `Pretty great. Somebody might bring me ${c.treat} later, so I'm feeling hopeful.` : `Content. Life at the sanctuary is calm, and calm is my favorite.`,
      c.voice === 'elder' ? `My joints are a little creaky, but my heart is full. Thank you for asking.` : `Wonderful! I just had a nice roll in the dirt.`,
      `I'm doing well. Safe, fed, and with my friends. What more could I want?`
    ]
  },

  story: {
    label: 'How did you get here?',
    personal: 'story',
    keys: [['how did you get here', 8], ['your story', 7], ['end up', 8], ['ended up', 8], ['how did you come to', 8], ['rescue', 6], ['rescued', 6], ['where did you come from', 7], ['how did you come', 6], ['before the sanctuary', 6], ['adopted', 5], ['why are you here', 6], ['where were you before', 6]],
    lines: (c) => c.story ? [
      `Here's my story. ${c.story} Now this is my forever home.`,
      `${c.story} I'm so grateful I ended up at Sierra Alpaca Sanctuary.`,
      `It's a bit of a story. ${c.story} Things are much better now.`,
      `${c.story} Now I get to spend my days with my ${c.herd}, and that makes me happy.`,
      `You really want to know? ${c.story} And that's how I became part of the family here.`
    ] : [
      c.description ? `${c.description} Sierra Alpaca Sanctuary is my forever home now.` : `Sierra Alpaca Sanctuary is my forever home now, and I love it here.`,
      `My humans know my whole story better than I can tell it. Come visit and they'll share it with you!`,
      `I live here at the sanctuary with my ${c.herd}. It's safe, quiet, and full of hay. That's the best part of my story.`,
      `Every animal here has a story. Mine ended happily: I'm here, I'm safe, and I'm loved.`,
      `I came to live at Sierra Alpaca Sanctuary in Camino, California, and I'm never leaving!`
    ]
  },

  treat: {
    label: "What's your favorite treat?",
    personal: 'treat',
    keys: [['favorite treat', 9], ['favorite food', 8], ['favourite', 6], ['treat', 5], ['treats', 5], ['snack', 5], ['yummy', 4], ['what do you like to eat', 7], ['tasty', 4]],
    lines: (c) => c.treat ? [
      `${cap(c.treat)}! Definitely ${c.treat}. Just thinking about it makes me happy.`,
      `If you show up with ${c.treat}, we will be best friends forever.`,
      `My favorite treat is ${c.treat}. My humans only give it to me sometimes, which makes it extra special.`,
      `${cap(c.treat)}. I can hear the bag rustle from across the pasture!`,
      `Easy question: ${c.treat}. ${c.S.treats}`
    ] : [
      `${c.S.treats}`,
      `Treats are for special occasions! ${c.isAlpaca ? 'A little piece of carrot makes my day.' : 'A slice of apple makes my whole day.'}`,
      `I'm not picky, but I never say no to a snack. Just a small one though, too many treats make my tummy upset.`,
      `My humans are careful with treats. Mostly I eat hay and grass, and honestly I love it.`,
      `${c.isAlpaca ? 'Carrots, pumpkin, and apple slices' : 'Apples, carrots, and leafy greens'} are my favorite kinds of treats.`
    ]
  },

  diet: {
    label: 'What do you eat?',
    keys: [['what do you eat', 9], ['what do you eat all day', 9], ['diet', 6], ['food', 3], ['eat', 3], ['hay', 4], ['grass', 4], ['hungry', 4], ['meal', 4], ['feed', 3]],
    lines: (c) => [
      c.S.diet,
      `Mostly ${c.isAlpaca ? 'grass hay, pasture, and special alpaca minerals' : 'grass and hay'}. I could graze all day long!`,
      `${c.S.diet} ${c.cat === 'baby' ? "I'm still learning what's yummy by watching the grown-ups." : ''}`.trim(),
      c.isAlpaca ? `Fun fact: I have three stomach compartments, so I chew my food twice! It's called chewing cud.` : `Fun fact: I have four stomach compartments, so I chew my food twice! It's called chewing cud.`,
      c.cat === 'senior' ? `At my age, I like soft hay that's easy on my teeth. My humans make sure I get the good stuff.` : `Hay for breakfast, grass for lunch, hay for dinner. It never gets old!`
    ]
  },

  friend: {
    label: "Who's your best friend?",
    personal: 'friend',
    keys: [['best friend', 9], ['friend', 5], ['friends', 5], ['buddy', 5], ['who do you hang out', 7], ['who do you like', 5], ['family', 4], ['herd', 3], ['flock', 3]],
    lines: (c) => c.friend ? [
      `My best friend is ${c.friend}! We do almost everything together.`,
      `${cap(c.friend)}, for sure. If you see one of us, the other is usually close by.`,
      `That's ${c.friend}. We graze side by side every day.`,
      `${cap(c.friend)}! When I'm nervous, being near ${c.friend} makes me feel brave.`,
      `I love my whole ${c.herd}, but ${c.friend} is my favorite. Don't tell the others!`
    ] : [
      `My whole ${c.herd} is my family! ${c.S.social}`,
      `I love everyone here. ${c.isAlpaca ? 'Alpacas need each other. A lonely alpaca is a stressed alpaca.' : 'Sheep need their flock. Being alone is really scary for us.'}`,
      `I have lots of friends here. We graze together, nap together, and look out for each other.`,
      `Everybody in the ${c.herd}! Come visit and you can see who I hang out with.`,
      `We're one big family at the sanctuary. ${c.isAlpaca ? 'We hum to each other all day.' : 'We baa to check on each other all day.'}`
    ]
  },

  quirk: {
    label: 'Tell me something funny about you',
    personal: 'quirk',
    keys: [['something funny', 9], ['funny about you', 9], ['quirk', 7], ['habit', 6], ['weird', 5], ['silly', 5], ['secret', 6], ['fun fact about you', 9], ['something about you', 6]],
    lines: (c) => c.quirk ? [
      `Okay, here's a secret: ${c.quirk}`,
      `${endPunct(cap(c.quirk))} My humans think it's hilarious.`,
      `Promise not to laugh? ${endPunct(cap(c.quirk))}`,
      `Everyone here knows this about me: ${c.quirk}`,
      `${endPunct(cap(c.quirk))} I can't help it, it's just who I am!`
    ] : [
      c.isAlpaca ? `Sometimes I roll in the dirt, then shake it all off right next to someone. Oops!` : `Sometimes I baa just to see who baas back.`,
      c.isAlpaca ? `When I'm really happy I do a jump with all four feet in the air. It's called pronking!` : `When I'm happy I do a little hop. Humans call it a lamb bounce, even for grown-ups!`,
      `I always know exactly when it's dinner time. I'm never late for dinner. Never.`,
      `I like to stare at visitors. I'm not being rude, I'm just studying you!`,
      c.isAlpaca ? `We alpacas all use the same bathroom spot. It's very organized!` : `I follow my friends everywhere. If they go left, I go left. It's a sheep thing.`
    ]
  },

  personality: {
    label: 'What are you like?',
    keys: [['what are you like', 9], ['personality', 7], ['describe yourself', 8], ['tell me about yourself', 8], ['about you', 5], ['who are you', 6], ['introduce yourself', 7], ['your name', 6], ['what is your name', 7]],
    lines: (c) => {
      const base = c.a.personality ? `${endPunct(cap(c.a.personality))}` : '';
      const intro = c.a.nickname ? `I'm ${c.name}, but my friends call me ${c.a.nickname}.` : `I'm ${c.name}.`;
      return [
        `${intro} ${base} That's me in a nutshell!`.trim(),
        {
          baby: `I'm little and I'm learning everything! Today I learned that puddles are wet.`,
          shy: `I'm a bit shy at first. But once I trust you, I'll come say hi.`,
          protective: `I look after the others. If something seems off, I'm the first to notice.`,
          independent: `I do things my own way. I like my space, but I'm loyal to my ${c.herd}.`,
          elder: `I've seen a lot of seasons. These days I prefer quiet afternoons and a good patch of shade.`,
          playful: `I'm full of energy! Running, jumping, zooming, that's my thing.`,
          curious: `I'm curious about EVERYTHING. New bucket? I need to sniff it.`,
          gentle: `I'm calm and gentle. I like slow, quiet friends best.`,
          friendly: `I'm friendly and easygoing. I like meeting new people!`
        }[c.voice],
        `${intro} I'm a ${c.breedLabel}${c.age ? ` and I'm ${c.age} old` : ''}. ${base}`.trim(),
        c.B.personality || c.S.behavior,
        `${base} Come visit and see for yourself!`.trim()
      ];
    }
  },

  age: {
    label: 'How old are you?',
    keys: [['how old', 9], ['your age', 8], ['birthday', 7], ['when were you born', 9], ['age', 4]],
    lines: (c) => c.age ? [
      `I'm ${c.age} old! ${c.S.lifespan}`,
      c.cat === 'baby' ? `I'm only ${c.age} old! Still a baby!` : c.cat === 'senior' ? `I'm ${c.age} old. I'm one of the wise ones around here.` : `I'm ${c.age} old. Right in the prime of life!`,
      `${c.age}! ${c.cat === 'senior' ? "I've seen a lot of springs." : 'And every year here has been a good one.'}`,
      `My humans say I'm ${c.age} old. I don't count, I just eat hay.`,
      `I'm ${c.age} old. ${c.isAlpaca ? 'Alpacas can live 15 to 25 years!' : 'Sheep at sanctuaries can live into their teens!'}`
    ] : [
      `My humans know my exact age. I just know I'm old enough to love hay!`,
      c.S.lifespan,
      `Age is just a number. Hay is forever.`,
      `I'm not sure exactly, but I feel young at heart!`,
      `Ask my humans when you visit, they keep track of all our birthdays.`
    ]
  },

  day: {
    label: 'What do you do all day?',
    keys: [['what do you do', 8], ['all day', 7], ['your day', 7], ['routine', 6], ['daily', 5], ['typical day', 8], ['bored', 5]],
    lines: (c) => c.isAlpaca ? [
      `I wake up with the sun, graze while it's cool, nap in the shade in the afternoon, and have hay with my herd at dinner.`,
      `Graze. Hum. Nap. Watch the humans. Graze again. It's a very good schedule.`,
      `Mornings are for grazing, afternoons are for shade, and evenings are for hanging out with the herd.`,
      `I spend a lot of my day keeping watch. Alpacas notice everything!`,
      c.cat === 'baby' ? `I follow the grown-ups around and copy them. Then I nap. A lot.` : `Some days we visit schools or nursing homes. Those are my favorite days!`
    ] : [
      `I follow my flock! We graze together, rest together, and move together.`,
      `Graze, chew, nap, repeat. Sheep life is a good life.`,
      `Mornings I'm out grazing, afternoons I'm chewing my cud in the shade.`,
      `Wherever my flock goes, I go. If one of us moves, we all move!`,
      c.cat === 'baby' ? `I bounce around, then I nap. Then I bounce more!` : `Some days we get visitors. I always check if they brought snacks.`
    ]
  },

  sounds: {
    label: 'What sounds do you make?',
    keys: [['sound', 6], ['sounds', 6], ['noise', 6], ['hum', 6], ['humming', 6], ['baa', 6], ['bleat', 6], ['talk', 3], ['speak', 3], ['communicate', 5]],
    lines: (c) => c.isAlpaca ? [
      c.S.sounds,
      `Mmmmmm! That's a hum. I hum when I'm curious, happy, or a little worried.`,
      `If I see something scary, I make a loud alarm call. It sounds a bit like a squeaky donkey!`,
      `I hum to my friends all day. It's like we're chatting quietly.`,
      `Moms hum to their babies, and babies hum back. It's how we stay close.`
    ] : [
      c.S.sounds,
      `Baaaa! That one means "where is everybody?"`,
      `I have different baas for different things. Hungry baa, lonely baa, happy baa.`,
      `Mama sheep and their lambs know each other's voices, even in a big crowd!`,
      `Sometimes I make soft little murmurs to my best friends. It's sheep for "I'm here."`
    ]
  },

  fiber: {
    label: (c) => c.isAlpaca ? 'Tell me about your fleece!' : 'Tell me about your wool!',
    keys: [['fleece', 7], ['wool', 7], ['fiber', 7], ['fluffy', 6], ['soft', 5], ['fur', 6], ['coat', 5], ['haircut', 6], ['shear', 7], ['shearing', 7]],
    lines: (c) => [
      `${c.S.fiber}${c.B.fiber ? ' ' + c.B.fiber : ''}`,
      c.isAlpaca ? `So soft! Alpaca fleece is softer than sheep wool and doesn't make people itchy.` : `It's cozy! My wool keeps me warm in winter.`,
      c.S.shearing || `I get a haircut once a year in spring. It feels SO good to lose all that weight!`,
      c.isAlpaca ? `My fleece is hollow inside, like a tiny straw. That's why it's so warm!` : `Some sheep have wool and some have hair. Each one is a little different!`,
      `Every spring I get sheared. Afterward I look skinny and silly, but I feel great!`
    ]
  },

  origin: {
    label: (c) => c.isAlpaca ? 'Where do alpacas come from?' : 'Where do sheep come from?',
    keys: [['where do alpacas come from', 9], ['where do sheep come from', 9], ['origin', 6], ['history', 5], ['ancestors', 6], ['south america', 6], ['peru', 6], ['andes', 6], ['wild', 4]],
    lines: (c) => [
      c.S.origin,
      c.B.origin || c.S.origin,
      c.isAlpaca ? `My ancestors lived high in the Andes mountains in Peru, Bolivia, and Chile!` : `Sheep have been friends with humans for about 10,000 years. That's a LONG friendship!`,
      c.isAlpaca ? `People in South America have raised alpacas for over 6,000 years for our fleece.` : `Sheep were one of the very first animals people ever kept on farms.`,
      c.isAlpaca ? `Our wild cousins are called vicuñas. They still live in the mountains today!` : `Our wild cousins are called mouflon. They have big curly horns!`
    ]
  },

  breed: {
    label: (c) => `What kind of ${c.sp} are you?`,
    keys: [['what kind', 8], ['breed', 7], ['what type', 7], ['what are you', 6]],
    lines: (c) => [
      c.B.description || `I'm a ${c.breedLabel}!`,
      `I'm a ${c.breedLabel}. ${c.B.personality || ''}`.trim(),
      `I'm a ${c.breedLabel}! ${c.B.origin || 'And proud of it!'}`,
      `I'm a ${c.breedLabel}. ${c.B.fiber || c.S.fiber}`,
      `${c.breedLabel}! ${c.B.care || 'Every breed is special in its own way.'}`
    ]
  },

  sleep: {
    label: 'How do you sleep?',
    keys: [['sleep', 7], ['sleeping', 7], ['nap', 6], ['tired', 5], ['bed', 5], ['night', 4], ['dream', 5]],
    lines: (c) => c.isAlpaca ? [
      `I tuck my legs under my body and lie down. It's called cushing! I look like a fluffy loaf of bread.`,
      `Alpacas only need about 4 to 5 hours of sleep. We take lots of little naps.`,
      `Sometimes I sleep sprawled out flat on my side in the sun. It looks dramatic, but I'm just cozy!`,
      `We sleep close together, and someone always stays a little awake to keep watch.`,
      c.cat === 'baby' ? `I sleep a LOT. Growing is hard work!` : `I like naps in the shade after lunch. Best part of the day.`
    ] : [
      `I sleep curled up close to my flock. Being together keeps us safe and warm.`,
      `Sheep take lots of short naps instead of one long sleep.`,
      `I can doze off standing up! But real sleep happens lying down with my friends nearby.`,
      `At night we huddle up together. It's like a big wooly pile.`,
      c.cat === 'baby' ? `I nap all the time! Lambs need tons of sleep.` : `A sunny afternoon nap is my favorite.`
    ]
  },

  weather: {
    label: 'Do you get hot or cold?',
    keys: [['hot', 5], ['cold', 5], ['weather', 6], ['winter', 6], ['summer', 6], ['snow', 6], ['rain', 6], ['temperature', 6], ['heat', 5]],
    lines: (c) => c.isAlpaca ? [
      `Heat is harder for me than cold! My ancestors lived in chilly mountains.`,
      `In summer I hang out in the shade and sometimes my humans spray my legs with cool water. Ahhh.`,
      `Cold? Not me! My fleece is super warm. I can have snow on my back and stay toasty underneath.`,
      `When it rains, I usually head to the barn. Wet fleece is heavy!`,
      `My humans shear me in spring so I don't get too hot in summer.`
    ] : [
      `My wool keeps me warm in winter, but I need shade on hot days.`,
      `When it snows, I just keep grazing. My coat keeps the cold out!`,
      `Hot days are for lying in the shade and not moving much.`,
      `Rain doesn't bother me too much, but I like a dry barn at night.`,
      c.B.care || `My humans make sure I have shelter whatever the weather.`
    ]
  },

  spit: {
    label: (c) => c.isAlpaca ? 'Do you spit?' : 'How well can you see?',
    keys: (c) => c.isAlpaca ? [['spit', 9], ['spitting', 9]] : [['see', 4], ['eyes', 6], ['vision', 7], ['how well can you see', 9]],
    lines: (c) => c.isAlpaca ? [
      `We CAN spit, but mostly at each other, usually arguing over food. We almost never spit at people!`,
      `Only when I'm really upset. And it's mostly green grass juice. Ew, I know.`,
      `Spitting is how alpacas say "back off" to each other. If you're kind, you have nothing to worry about.`,
      `I've never spit at a visitor! Well... almost never.`,
      `Fun fact: after we spit, we let our lip hang down because it tastes bad to us too!`
    ] : [
      c.S.vision || `I can see almost all the way around me without turning my head!`,
      `My eyes have rectangle-shaped pupils. That helps me see predators coming from far away.`,
      `I can see almost 300 degrees around me. But I'm not great at telling how far away things are.`,
      `Shadows and sudden movements startle me. Please move slowly around me!`,
      `I can recognize my friends' faces, and yours too if you visit enough!`
    ]
  },

  llama: {
    label: (c) => c.isAlpaca ? 'Are you a llama?' : null,
    keys: [['llama', 9], ['difference between', 5]],
    lines: (c) => c.isAlpaca ? [
      `Nope, I'm an alpaca! Llamas are bigger with long banana-shaped ears. I'm smaller and fluffier.`,
      `People mix us up all the time! Llamas are like trucks, and alpacas are like teddy bears.`,
      `Llamas were raised to carry things. Alpacas were raised for our soft fleece. Very different jobs!`,
      `A llama is my big cousin. We're related, but don't call me a llama!`,
      `Look at my face: short and fluffy. That's an alpaca face!`
    ] : [
      `Nope! I'm a sheep. Llamas are WAY taller, with long necks. My alpaca friends are their cousins.`,
      `A llama? Baa! I'm a sheep, silly. But I do live with some alpacas, and they look a little like llamas.`,
      `Not a llama! Llamas don't baa. I do.`,
      `I'm a sheep! Llamas have long necks, and I have a nice short one.`,
      `Nope, sheep through and through!`
    ]
  },

  smart: {
    label: 'Are you smart?',
    keys: [['smart', 8], ['clever', 7], ['intelligent', 8], ['remember', 6], ['recognize', 6]],
    lines: (c) => c.isAlpaca ? [
      `Very! Alpacas remember who is kind to us, and who isn't, for a long time.`,
      `I'm smart enough to know exactly when dinner is, down to the minute.`,
      `Alpacas learn fast. We can learn to walk on a halter and come when called!`,
      `We watch everything and notice tiny changes. That's a kind of smart too.`,
      `Smart enough to stay away from the hose on bath day!`
    ] : [
      `Yes! Sheep can remember up to 50 other sheep faces for years.`,
      `Scientists found sheep can even recognize human faces. So I'll remember you!`,
      `I'm smarter than people think. I know where the gate is, when dinner is, and who has snacks.`,
      c.B.temperament || `I'm clever enough to find the best grass in the whole pasture.`,
      `We remember who is kind to us. Be nice, and I'll always be happy to see you.`
    ]
  },

  play: {
    label: 'What do you do for fun?',
    keys: [['for fun', 9], ['play', 7], ['fun', 5], ['game', 6], ['favorite thing to do', 9], ['run around', 7], ['zoomies', 8]],
    lines: (c) => c.isAlpaca ? [
      `I pronk! That's jumping with all four feet off the ground at once. It means I'm happy!`,
      `Rolling in the dirt is the BEST. It's like a spa day for alpacas.`,
      `Sometimes the whole herd gets the zoomies at sunset and we run laps together.`,
      c.voice === 'elder' ? `These days my fun is a sunny nap. I did plenty of running in my younger years.` : `I like chasing my friends around the pasture. Tag, you're it!`,
      `I love checking out anything new. A new bucket? A new visitor? Fun!`
    ] : [
      `I bounce! Sheep do a happy hop straight up in the air.`,
      `Running with my flock is the most fun. Wherever they go, I go!`,
      `Head-butting games with my friends. Gentle ones, don't worry.`,
      c.voice === 'elder' ? `My idea of fun is a quiet afternoon chewing my cud in the shade.` : `Climbing on things! Hay bales, rocks, anything I can stand on.`,
      `Racing the lambs. I don't always win.`
    ]
  },

  body: {
    label: null,
    keys: [['bite', 8], ['teeth', 8], ['weigh', 8], ['how big', 8], ['how tall', 8], ['fast', 6], ['run', 4], ['color', 7], ['colour', 7], ['heavy', 6]],
    lines: (c) => {
      const m = c.msg || '';
      if (/bite|teeth/.test(m)) return [`I don't bite! I don't even have top front teeth, just a hard pad. I grab grass with my lips.`, `Nope, no biting here! I have no teeth on top in the front, only a gummy pad.`];
      if (/weigh|heavy|big|tall/.test(m)) return c.isAlpaca ? [`Grown-up alpacas weigh about 100 to 200 pounds, and stand about 3 feet tall at the shoulder.`, `I'm about as tall as a kitchen counter at my shoulders. My neck makes me look taller!`] : [`Most grown-up sheep weigh between 100 and 200 pounds, depending on the breed.`, `I'm about as tall as a big dog. Much fluffier though!`];
      if (/fast|run/.test(m)) return c.isAlpaca ? [`Alpacas are surprisingly fast when we want to be! You should see the herd zoom at dinner time.`] : [`Pretty fast when I want to be! Especially when someone shakes the feed bucket.`];
      if (/colou?r/.test(m)) return c.isAlpaca ? [`Alpacas come in about 22 natural colors, from white to brown to gray to black!`] : [`Sheep come in white, black, brown, and even spotted! Come see my colors in person.`];
      return [`Come visit and see me in person!`];
    }
  },

  kids: {
    label: null,
    keys: [['kids', 8], ['children', 8], ['school', 6], ['like kids', 9]],
    lines: (c) => [
      `I love kids! Especially calm ones who move slowly and talk softly.`,
      `Kids are my favorite visitors. They always notice the fun stuff, like my funny faces.`,
      `We visit schools sometimes! Kids who are patient always become my best friends.`,
      c.voice === 'shy' ? `I like kids... I just need them to be quiet and gentle at first.` : `Kids are great! They're closer to my height, so we can look eye to eye.`,
      `If a kid sits quietly, I might come over to sniff their hair. That means I like them!`
    ]
  },

  poop: {
    label: 'Where do you go potty?',
    keys: [['poop', 9], ['potty', 9], ['bathroom', 8], ['pee', 7], ['manure', 7], ['toilet', 8]],
    lines: (c) => c.isAlpaca ? [
      `This is my favorite fact! Alpacas all use the same few poop piles. We're very tidy!`,
      `We pick shared bathroom spots for the whole herd. It keeps the pasture clean.`,
      `Our poop is called "beans" because it looks like little beans. Gardeners love it!`,
      `When one alpaca goes to the potty pile, everyone else suddenly has to go too. True story!`,
      c.S.poop
    ] : [
      `Wherever I am! Sheep aren't as tidy as alpacas, sorry.`,
      `Sheep poop comes out in little pellets. Kind of like cocoa puffs. Don't eat them!`,
      c.S.poop,
      `I don't have a bathroom spot. I just go while I graze. Multitasking!`,
      `My humans scoop the barn and turn it into compost for the garden.`
    ]
  },

  pet: {
    label: 'Can I pet you?',
    keys: [['pet you', 9], ['can i pet', 9], ['touch', 6], ['hug', 7], ['cuddle', 7], ['scratch', 6], ['brush', 5]],
    lines: (c) => c.isAlpaca ? [
      `Alpacas aren't big on hugs, but a gentle touch on my neck is nice. Let me come to you!`,
      `Please don't touch my head, it makes me nervous. My neck and back are better.`,
      c.voice === 'shy' ? `Maybe... if you stand very still and let me sniff you first.` : `Sure! Hold your hand out flat and let me sniff it first.`,
      `Move slowly and talk softly. Calm people are my favorite people.`,
      `Come visit and we'll see! I'm more likely to say hi if you're patient.`
    ] : [
      `Yes please! Chin scratches are the best.`,
      `I love gentle scratches on my cheeks and under my chin.`,
      c.voice === 'shy' ? `Maybe... let me come to you first, okay?` : `Of course! Just be gentle and move slowly.`,
      `If you sit quietly, I might come lean on you. That's sheep for "I like you."`,
      `Come visit and you can! Bring patience, and maybe an apple slice.`
    ]
  },

  babies: {
    label: (c) => c.cat === 'baby' ? 'What is it like being a baby?' : `What are baby ${c.isAlpaca ? 'alpacas' : 'sheep'} called?`,
    keys: [['baby', 6], ['babies', 6], ['cria', 7], ['lamb', 6], ['mom', 5], ['mother', 5], ['born', 4]],
    lines: (c) => c.cat === 'baby' ? [
      `Being a baby is great! Everything is new and everyone takes care of me.`,
      `I stay close to the grown-ups. They teach me what's safe to eat and where to nap.`,
      `My legs are still a little wobbly, but I'm getting faster every day!`,
      `I'm called a ${c.isAlpaca ? 'cria' : 'lamb'}! That's the word for baby ${c.isAlpaca ? 'alpaca' : 'sheep'}.`,
      `I nap, I eat, I run around, I nap again. Baby life is the best life.`
    ] : c.isAlpaca ? [
      `Baby alpacas are called crias! They can stand and walk within an hour of being born.`,
      `Alpaca moms are pregnant for almost a whole year, and usually have just one baby.`,
      `Crias are usually born in the morning, so they can dry off in the sun before night. Smart, right?`,
      `A newborn cria weighs about as much as a big bag of flour, 15 to 19 pounds.`,
      `Moms hum to their crias right after they're born. It's how they learn each other's voice.`
    ] : [
      `Baby sheep are called lambs! They can stand up just minutes after being born.`,
      `Sheep often have twins! Sometimes even triplets.`,
      `Lambs know their mom's voice, even in a big noisy flock.`,
      `Lambs love to play. They run, jump, and bounce straight up in the air!`,
      `A group of lambs playing together is sometimes called a lamb race. It's very silly.`
    ]
  },

  joke: {
    label: 'Tell me a joke!',
    keys: [['joke', 9], ['funny', 5], ['make me laugh', 9], ['laugh', 5]],
    lines: (c) => c.isAlpaca ? [
      `What do you call an alpaca with no legs? A fluffy rug! *hums at own joke*`,
      `Why did the alpaca bring a pen to the barn? To write some alpaca-lyptic poetry! Okay that one was bad.`,
      `Alpaca my bags, we're going on vacation! Get it? Alpaca? I pack-a? *hums proudly*`,
      `What's an alpaca's favorite dance? The llama-rena! Don't tell the llamas I said that.`,
      `Why don't alpacas ever get lost? Because they always follow the herd-ections!`
    ] : [
      `What do you call a sheep with no legs? A cloud! *baas laughing*`,
      `Why did the sheep go to the spa? For a baa-th!`,
      `What do sheep say at the end of the year? Happy New Ewe!`,
      `Where do sheep get haircuts? At the baa-baa shop!`,
      `What's a sheep's favorite car? A Lamb-orghini!`
    ]
  },

  visit: {
    label: 'Can I visit you?',
    keys: [['visit', 8], ['come see', 8], ['meet you', 8], ['where are you', 8], ['where do you live', 8], ['location', 6], ['address', 6], ['come to the farm', 8]],
    lines: (c) => [
      `I'd love that! We're in Camino, California, in the Sierra foothills. Book a visit on the Book a Visit page!`,
      `Yes please! Just use the Book a Visit page and my humans will set it up.`,
      `Come say hi! We also visit schools, nursing homes, and events. Check out the Book a Visit page.`,
      c.voice === 'shy' ? `You can come... I might hide at first, but I'll peek at you!` : `Please come! I'll be the one staring at you from across the pasture.`,
      `We live at Sierra Alpaca Sanctuary in Camino. Book a visit and bring your best calm energy!`
    ]
  },

  help: {
    label: 'How can I help you?',
    keys: [['how can i help', 9], ['help you', 7], ['donate', 9], ['donation', 9], ['support', 6], ['sponsor', 9], ['give money', 8], ['adopt you', 7]],
    lines: (c) => [
      `That's so kind! Donations buy my hay, my vet visits, and keep my barn warm. Check out the Donate page!`,
      `Every bit helps feed me and my ${c.herd}. You can donate on the Donate page.`,
      `You can donate, visit, or tell your friends about us! The Donate page has everything.`,
      `Hay costs a lot when there are so many of us! A donation helps keep our bellies full.`,
      `Our shop has goodies too, and every purchase helps take care of us!`
    ]
  },

  sanctuary: {
    label: null,
    keys: [['sanctuary', 6], ['what is this place', 8], ['mission', 6], ['who takes care', 7], ['owner', 5], ['noah', 6], ['your humans', 6]],
    lines: (c) => [
      `Sierra Alpaca Sanctuary is our forever home. ${c.about}`,
      `This is a rescue sanctuary in Camino, California. Animals come here to be safe and loved forever.`,
      `My humans take great care of us. They're calm and gentle, which is exactly what we like.`,
      `We also visit kids and seniors to share some calm, happy moments. It's my favorite job!`,
      `It's the best place in the world. Lots of hay, lots of friends, and lots of love.`
    ]
  },

  compliment: {
    label: null,
    keys: [['love you', 8], ['cute', 7], ['adorable', 7], ['pretty', 6], ['beautiful', 6], ['so sweet', 6], ['awesome', 5], ['cool', 4]],
    lines: (c) => [
      `*${c.sound} happily* You're making me blush under all this ${c.isAlpaca ? 'fleece' : 'wool'}!`,
      `Aww, thank you! You're pretty wonderful yourself. 💕`,
      c.voice === 'shy' ? `*hides face* Th-thank you...` : `I know! Just kidding. Thank you, that's so nice.`,
      `${c.act} That made my whole day.`,
      `You're my new favorite visitor!`
    ]
  },

  thanks: {
    label: null,
    keys: [['thank', 8], ['thanks', 8], ['appreciate', 6]],
    lines: (c) => [`You're welcome! ${c.act}`, `Anytime, friend!`, `Happy to help! Come visit me sometime.`, `My pleasure! Got any more questions?`, `You're very welcome!`]
  },

  bye: {
    label: null,
    keys: [['bye', 9], ['goodbye', 9], ['see you', 8], ['gotta go', 8], ['good night', 8], ['goodnight', 8]],
    lines: (c) => [
      `Bye, friend! ${c.act} Come visit me in Camino sometime!`,
      `See you later! I'll be right here, probably eating.`,
      c.voice === 'shy' ? `Bye... I'm glad you talked to me.` : `Goodbye! Thanks for chatting with me!`,
      `Bye bye! Tell your friends about the sanctuary!`,
      `${c.act} Farewell! Don't forget me!`
    ]
  },

  sad: {
    label: null,
    keys: [['sad', 8], ['lonely', 8], ['upset', 7], ['bad day', 8], ['scared', 6], ['anxious', 7], ['miss', 4]],
    lines: (c) => [
      `${c.act} I'm sorry you're feeling that way. I'm here. Animals like me know that just being together helps.`,
      `Come sit with me for a minute. Slow breaths. The hay will still be here, and so will I. 💕`,
      `When my ${c.herd} feels scared, we stand close together. Is there someone you can stand close to today?`,
      `Even on hard days, the sun comes back up. I hope tomorrow is softer for you.`,
      `Sending you a big fluffy hum. I hope you feel better soon.`
    ]
  }
};

// ---------- Food safety (typed questions like "can you eat chocolate?") ----------

const SAFE = { Alpaca: ['carrot', 'apple', 'pumpkin', 'banana', 'lettuce', 'celery', 'hay', 'grass'], Sheep: ['carrot', 'apple', 'lettuce', 'pumpkin', 'watermelon', 'celery', 'hay', 'grass'] };
const TOXIC = ['avocado', 'onion', 'garlic', 'chocolate', 'bread', 'candy', 'cookie', 'chips', 'dog food', 'cat food', 'horse feed', 'chicken feed', 'meat', 'rhododendron', 'azalea', 'oleander'];

function foodCheck(m, c) {
  if (!/\b(eat|have|give|feed|safe|okay|ok|like)\b/.test(m)) return null;
  for (const f of TOXIC) if (m.includes(f)) return `No! ${cap(f)} is dangerous for ${c.sp}s. ${c.S.toxic}`;
  for (const f of (SAFE[c.a.species] || SAFE.Alpaca)) if (m.includes(f)) return f === 'hay' || f === 'grass'
    ? `Yes! ${cap(f)} is my everyday food. I could eat it all day!`
    : `Yes, ${f} is a yummy treat for me! Just a small piece though. Treats are for special occasions.`;
  return null;
}

// ---------- Engine ----------

function createChatEngine({ speciesKnowledge, breedKnowledge, calcAge, getAgeCategory }) {
  function context(animal, settings) {
    const isAlpaca = animal.species === 'Alpaca';
    const cat = getAgeCategory(animal.birthday);
    return {
      a: animal,
      name: animal.name,
      sp: clean(animal.species).toLowerCase() || 'animal',
      isAlpaca,
      cat,
      age: animal.birthday ? spokenAge(calcAge(animal.birthday)) : '',
      voice: getVoice(animal, cat),
      S: speciesKnowledge[animal.species] || speciesKnowledge.Alpaca,
      B: breedKnowledge[animal.breed] || {},
      breedLabel: `${clean(animal.breed)} ${clean(animal.species).toLowerCase()}`.trim(),
      herd: isAlpaca ? 'herd' : 'flock',
      sound: isAlpaca ? 'hums' : 'baas',
      act: isAlpaca ? '*hums softly*' : '*baas gently*',
      story: clean(animal.rescueStory),
      treat: clean(animal.favoriteTreat),
      friend: clean(animal.bestFriend),
      quirk: clean(animal.quirk),
      description: clean(animal.description),
      about: clean(settings && settings.about) || 'Animals come here to be safe and loved forever.'
    };
  }

  const resolve = (v, c) => typeof v === 'function' ? v(c) : v;

  function matchTopic(message, c) {
    const m = ' ' + message.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').replace(/'/g, '').replace(/\s+/g, ' ').trim() + ' ';
    let best = null, bestScore = 0;
    for (const [id, t] of Object.entries(TOPICS)) {
      let score = 0;
      for (const [k, w] of resolve(t.keys, c)) {
        const kk = k.replace(/'/g, '');
        if (t.exactStart) { if (m.startsWith(' ' + kk + ' ')) score = Math.max(score, w); }
        else if (m.includes(' ' + kk + ' ') || (kk.length > 4 && m.includes(' ' + kk))) score += w;
      }
      if (score > bestScore) { bestScore = score; best = id; }
    }
    // A greeting followed by a real question: answer the question
    return bestScore >= 3 ? best : null;
  }

  function lineFor(topicId, c, state) {
    const lines = TOPICS[topicId].lines(c).filter(Boolean);
    const used = state.used[topicId] || [];
    let options = lines.map((_, i) => i).filter(i => !used.includes(i));
    if (options.length === 0) { state.used[topicId] = []; options = lines.map((_, i) => i); }
    const i = pick(options);
    state.used[topicId] = [...(state.used[topicId] || []), i];
    return voiced(lines[i], c);
  }

  // Question buttons: personal topics first, fun ones next, visit/help once they're warmed up.
  const PERSONAL = ['story', 'treat', 'friend', 'quirk'];
  const FUN = ['joke', 'poop', 'play', 'spit', 'llama', 'smart', 'sleep', 'sounds', 'fiber', 'diet', 'day', 'pet', 'babies', 'age', 'personality', 'weather', 'origin', 'breed'];

  function suggestions(animal, state, settings) {
    const c = context(animal, settings);
    const asked = state.asked || [];
    const fresh = (id) => !asked.includes(id) && !!resolve(TOPICS[id].label, c);
    const personalFilled = PERSONAL.filter(id => fresh(id) && c[TOPICS[id].personal]);
    const personalEmpty = PERSONAL.filter(id => fresh(id) && !c[TOPICS[id].personal]);
    const fun = FUN.filter(fresh).sort(() => Math.random() - 0.5);
    let pool = [...personalFilled, ...fun.slice(0, 2), ...personalEmpty, ...fun.slice(2)];
    const n = state.count || 0;
    if (n >= 3 && fresh('help')) pool.splice(2, 0, 'help');
    if (n >= 5 && fresh('visit')) pool.splice(1, 0, 'visit');
    if (pool.length < 3) pool = [...pool, ...FUN.filter(id => !pool.includes(id))];
    return [...new Set(pool)].slice(0, 3).map(id => ({ topic: id, label: resolve(TOPICS[id].label, c) }));
  }

  // Returns { response, topic } where topic is null if nothing matched.
  function reply(animal, { message, topic }, state, settings) {
    const c = context(animal, settings);
    c.msg = String(message || '').toLowerCase();
    state.asked = state.asked || [];
    state.used = state.used || {};
    state.count = (state.count || 0) + 1;

    let id = topic && TOPICS[topic] ? topic : null;
    if (!id && message) {
      const food = foodCheck(' ' + message.toLowerCase() + ' ', c);
      if (food) return { response: voiced(food, c), topic: 'food' };
      id = matchTopic(message, c);
    }
    if (!id) return { response: null, topic: null };
    if (!state.asked.includes(id)) state.asked.push(id);
    return { response: lineFor(id, c, state), topic: id };
  }

  function fallback(animal, settings) {
    const c = context(animal, settings);
    return voiced(pick([
      `Hmm, I'm not sure about that one! Try tapping one of the questions below.`,
      `*${c.sound} thoughtfully* That one's too tricky for a ${c.sp}. Ask me something else?`,
      `I don't know that one, but I know lots about ${c.sp} life! Try a question below.`,
      `Oops, my ${c.isAlpaca ? 'fluffy' : 'wooly'} brain got confused. Pick a question below!`
    ]), c);
  }

  return { reply, suggestions, fallback, TOPICS };
}

module.exports = { createChatEngine };
