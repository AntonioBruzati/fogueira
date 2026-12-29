const $ = (id) => document.getElementById(id);
const HELP = {
  auto: 'Janela: só o som daquele programa. Tela: o som do PC, sem as vozes da chamada.',
  all: 'O som do PC inteiro, sem as vozes da chamada, mesmo ao escolher uma janela.',
  none: 'Quem assiste vê só a imagem.',
};
const sound = $('sound');
const saved = localStorage.getItem('som');
if (HELP[saved]) sound.value = saved;
const explain = () => { $('sound-help').textContent = HELP[sound.value]; };
explain();
sound.addEventListener('change', () => {
  localStorage.setItem('som', sound.value);
  explain();
});

for (const source of await window.local.sources()) {
  const button = document.createElement('button');
  button.className = 'source';
  const image = Object.assign(document.createElement('img'), { src: source.image, alt: '' });
  const name = Object.assign(document.createElement('span'), { textContent: source.name });
  button.append(image, name);
  button.addEventListener('click', () => window.local.pick({ id: source.id, sound: sound.value }));
  $(source.screen ? 'screens' : 'windows').append(button);
}
$('cancel').addEventListener('click', () => window.local.pick(null));
addEventListener('keydown', (event) => { if (event.key === 'Escape') window.local.pick(null); });
