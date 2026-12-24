const $ = (id) => document.getElementById(id);
const address = $('address');
address.value = localStorage.getItem('endereco') ?? '';

async function run(action) {
  const buttons = document.querySelectorAll('button');
  buttons.forEach((button) => { button.disabled = true; });
  $('message').textContent = '';
  try {
    await action(); // se der certo, esta janela é trocada pelo aplicativo
  } catch (err) {
    $('message').textContent = err.message;
    buttons.forEach((button) => { button.disabled = false; });
  }
}

$('host').addEventListener('click', () => run(() => window.local.host()));
$('connect').addEventListener('submit', (event) => {
  event.preventDefault();
  localStorage.setItem('endereco', address.value.trim().split('?')[0]);
  run(() => window.local.connect(address.value));
});
