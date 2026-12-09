'use strict';

const query = new URLSearchParams(window.location.search);
const message = document.getElementById('login-aviso');
if (query.has('senha') || query.has('aguarde') || query.has('origem')) {
  if (query.has('senha')) message.textContent = 'Usuário ou senha incorretos. Tente de novo.';
  else if (query.has('aguarde')) message.textContent = 'Muitas tentativas. Aguarde um minuto e tente de novo.';
  else message.textContent = 'Abra o endereço da Sala diretamente em uma aba e tente entrar novamente.';
  message.hidden = false;
}
