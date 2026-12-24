const $ = (id) => document.getElementById(id);

for (const source of await window.local.sources()) {
  const button = document.createElement('button');
  button.className = 'source';
  const image = Object.assign(document.createElement('img'), { src: source.image, alt: '' });
  const name = Object.assign(document.createElement('span'), { textContent: source.name });
  button.append(image, name);
  button.addEventListener('click', () => window.local.pick({ id: source.id, sound: $('sound').checked }));
  $(source.screen ? 'screens' : 'windows').append(button);
}
$('cancel').addEventListener('click', () => window.local.pick(null));
addEventListener('keydown', (event) => { if (event.key === 'Escape') window.local.pick(null); });
