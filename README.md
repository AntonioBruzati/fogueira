# Fogueira

Servidores com canais de texto e de voz, chat em tempo real e transmissão de tela em alta qualidade. Projeto original: nome, visual e código próprios, sem ligação com o Discord. O tema homenageia o curso de Mecatrônica do SENAI-SP; a logo e o nome SENAI pertencem à instituição, e este é um projeto pessoal, sem vínculo oficial.

## Programa para Windows (.exe)

O servidor vai dentro do programa. Quem usa não precisa instalar Node nem abrir o navegador.

- **Hospedar neste PC:** liga o servidor e abre a Fogueira. Contas e mensagens ficam em `%APPDATA%\Fogueira\servidor`.
- **Conectar a um amigo:** cole o link de convite que ele enviou.

Na primeira vez que você hospedar, o Windows pergunta se a Fogueira pode usar a rede. Permita em redes privadas, ou seus amigos não conseguirão entrar. O programa não tem assinatura digital, então o SmartScreen pode avisar: clique em "Mais informações" e "Executar assim mesmo".

### Amigos em outras redes

1. Com o servidor ligado, clique em **Convidar pessoas** e em **Em outra casa: criar link da internet**.
2. Mande o link que aparecer. Seu amigo cola em **Conectar a um amigo** ou abre direto no navegador.

O que saber:

- O link muda cada vez que você liga o acesso, e para de funcionar quando você desliga ou fecha o programa. As contas continuam as mesmas.
- Pela internet, só cria conta quem tem um convite válido. Mande o link só para quem você conhece; se ele vazar, gere um convite novo nas configurações do servidor.
- O acesso usa os [Quick Tunnels da Cloudflare](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/), gratuitos e sem conta, feitos para testes e sem garantia de disponibilidade. Para algo permanente, hospede o site (abaixo).
- Se a Cloudflare falhar, a Fogueira usa o [localhost.run](https://localhost.run/docs/forever-free) como reserva, também gratuito e sem conta, pelo `ssh` que vem no Windows. É mais lento (a página pode levar meio minuto para abrir, e as mensagens, uns 3 segundos), e o endereço pode mudar com o link aberto; o programa avisa quando isso acontecer.
- Mensagens e senhas passam pelo serviço que cria o link. Não repita na Fogueira uma senha que você usa em outro lugar.
- Chat e entrada passam pelo túnel. Voz e tela vão direto entre os PCs. Se aparecer "sem conexão direta" em alguém, a rede de um dos dois bloqueia isso: usem a mesma VPN, como o Tailscale, ou configure um TURN no site hospedado.
Para gerar os arquivos na pasta `dist/`:

```
npm install
npm run exe
```

## Rodar como site no seu computador

Precisa só do [Node.js](https://nodejs.org) 24 ou mais novo. O servidor não tem dependências para instalar.

```
npm start
```

Abra http://localhost:3000, crie uma conta e um servidor. Para testar sozinho, abra uma janela anônima com outra conta e use o link de **Convidar pessoas**.

Testes: `npm test`

## O que tem

- Contas com senha protegida (scrypt) e sessão em cookie `HttpOnly`
- Servidores com cor própria, convite por link, canais de texto e de voz e lista de membros
- Painel de estado com medidas reais: conexão com o servidor, tempo de resposta e ligações de voz
- O dono do servidor muda nome e cor, troca o convite, remove pessoas e apaga canais ou o servidor
- Histórico de mensagens, aviso de não lidas, "está escrevendo" e presença
- Chamada de voz com medidor do volume real de cada pessoa
- Transmissão de tela com som, de 720p a 4K, com troca de qualidade ao vivo e medidor real de resolução, fps e Mb/s
- Vídeo enviado só para quem clica em **Assistir**
- Várias telas ao mesmo tempo, em grade ou com uma ampliada, cada uma com seu volume

## Qualidade da transmissão

| Opção | Imagem | Envio por pessoa assistindo |
|---|---|---|
| Leve | 720p, 30 fps | até 2,5 Mb/s |
| Texto nítido | 1080p, 15 fps | até 5 Mb/s |
| Fluida | 1080p, 60 fps | até 8 Mb/s |
| Alta | 1440p, 60 fps | até 14 Mb/s |
| Máxima | 4K, 60 fps | até 25 Mb/s |

São limites máximos. O resultado depende do monitor, da placa de vídeo e da internet de quem transmite.

## Colocar na internet

O GitHub guarda o código, mas não roda o servidor (o GitHub Pages só serve páginas estáticas). Use um VPS ou uma hospedagem que aceite Node ou Docker.

1. **HTTPS é obrigatório.** Fora de `localhost`, os navegadores só liberam microfone e tela em HTTPS.
2. **Guarde a pasta `data/` em disco permanente.** O banco SQLite fica nela. Em hospedagens com disco temporário, contas e mensagens somem a cada reinício.
3. **Defina `TRUST_PROXY=1`** se houver um proxy na frente (quase sempre há). Isso marca o cookie como seguro e identifica o IP certo nos limites de tentativas.
4. **Configure um TURN** ([coturn](https://github.com/coturn/coturn) com `use-auth-secret`) em `TURN_URLS` e `TURN_SECRET`. Sem ele, pessoas em redes restritas, como 4G e empresas, podem não se conectar.

Com Docker:

```
docker build -t fogueira .
docker run -p 3000:3000 -e TRUST_PROXY=1 -v fogueira-dados:/app/data fogueira
```

As opções estão em [.env.example](.env.example).

## Limites conhecidos

- Voz e vídeo vão direto entre os navegadores, então cada pessoa pode ver o IP das outras na chamada. Quem transmite envia uma cópia para cada espectador. Funciona bem para turmas pequenas (o padrão é 8 por canal de voz); para plateias maiores, é preciso um servidor de mídia (SFU), como o LiveKit.
- Celulares entram na voz e assistem, mas os navegadores deles não transmitem a tela.
- No programa para Windows, transmitir uma janela leva só o som daquele programa, e transmitir uma tela leva o som do PC, sem as vozes da chamada. No navegador, o som depende do navegador e do sistema: Chrome e Edge no Windows oferecem.
- Não há recuperação de senha.
