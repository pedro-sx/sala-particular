# Sala Particular

Streaming pessoal para assistir, pelo navegador, aos vídeos guardados no seu próprio computador. A Sala oferece uma biblioteca de filmes e séries, contas individuais, legendas e qualidade de reprodução adaptativa.

![Biblioteca da Sala Particular com títulos e pôsteres fictícios](docs/midia/biblioteca.jpg)

[Assistir à demonstração em MP4](docs/midia/demonstracao.mp4)

## O que dá para fazer

- Adicionar vídeos pelo site ou copiá-los para a pasta `Filmes`.
- Buscar títulos e ver capas, sinopses e fichas. O TMDB é opcional, e as fichas também podem ser editadas manualmente.
- Criar contas de espectador com favoritos e progresso individuais. Duas contas podem reproduzir o mesmo vídeo simultaneamente.
- Usar **Qualidade → Automática** ou escolher uma resolução de 240p a 720p, conforme o arquivo. A opção **Original** usa o arquivo enviado.
- Ampliar o vídeo com **Modo TV**, que no iPad mantém o vídeo dentro da página para uso com o espelhamento de tela.

## Como funciona o servidor

```mermaid
flowchart LR
    B["Navegador"] -->|"Acesso local"| N["Servidor Node.js<br/>127.0.0.1:8787"]
    B -->|"HTTPS remoto"| T["Tailscale Funnel"]
    T -->|"Encaminha ao PC"| N
    N --> F["Filmes e legendas no disco"]
    N --> P["Contas, fichas e progresso"]
    N --> E["FFmpeg: trechos por qualidade"]
    E --> C["Cache de vídeo no disco"]
    N -.-> M["TMDB opcional"]
```

O Node.js roda no PC onde os filmes estão. Ele entrega as páginas HTML, faz a autenticação, indexa a pasta de mídia e atende os pedidos do player. O endereço local usa o loopback `127.0.0.1`. Para assistir nesse mesmo PC, basta abrir o navegador.

No modo **Original**, o navegador pede partes do arquivo com HTTP Range, inclusive quando você avança no filme. Nas outras qualidades, o navegador recebe uma playlist HLS. O servidor usa o FFmpeg para converter sob demanda os trechos pedidos e guarda os resultados em cache. Na opção **Automática**, o player pode trocar entre as versões conforme a conexão. O primeiro trecho de uma qualidade e saltos para trechos ainda sem cache podem demorar um pouco.

O acesso remoto usa o **Tailscale Funnel** como ponto de entrada HTTPS. Ele encaminha os pedidos ao processo local. No iPad ou em outro aparelho com navegador compatível, basta abrir o endereço HTTPS e entrar com uma conta da Sala. A velocidade de upload do PC e a conexão de quem assiste influenciam a reprodução simultânea. O repositório distribui o código. A reprodução depende do PC, do servidor e do Tailscale estarem em execução.

## Instalação no Windows

1. Instale o [Node.js 24](https://nodejs.org/) e confirme com `node --version`. O servidor usa os módulos nativos do Node.js.
2. Se quiser qualidade adaptativa, baixe uma compilação para Windows indicada pelo [FFmpeg](https://ffmpeg.org/download.html). Crie a pasta `tools` ao lado de `server.mjs` e coloque nela `ffmpeg.exe` e `ffprobe.exe`. O modo **Original** funciona mesmo sem essas ferramentas.
3. Na pasta do projeto, execute **Iniciar Sala.cmd**. Também é possível usar estes comandos em um terminal:

   ```powershell
   node preparar-acesso.mjs
   node server.mjs
   ```

4. Abra [a Sala neste PC](http://127.0.0.1:8787/). Use o usuário `admin` e a senha gerada em `Senha da Sala.txt`.
5. Copie um vídeo para `Filmes` ou use **Adicionar** no site. Para outras pessoas, abra **Contas → Criar conta** com seu login de administrador.

### Acesso de fora de casa

Instale o [Tailscale no PC](https://tailscale.com/docs/install/windows), conecte-o à sua conta e deixe a Sala rodando. Para habilitar um endereço acessível pelo navegador de aparelhos de fora da sua rede, execute no Terminal como administrador:

```powershell
tailscale funnel --bg 8787
```

Na primeira ativação, o Tailscale pode abrir uma página de autorização. Use o endereço HTTPS que o comando mostrar. O endereço do Funnel é público; a biblioteca e os vídeos exigem login. Para restringir o acesso aos dispositivos da sua rede Tailscale, use [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve). [Documentação do Funnel](https://tailscale.com/docs/features/tailscale-funnel)

### Capas e legendas

- Para cadastrar o TMDB, entre como administrador no endereço local e abra **Configurar TMDB**. Cole o **API Read Access Token** da sua conta. Os espectadores podem ver as fichas, e o administrador pode editá-las.
- Para usar arquivos locais, coloque uma capa JPG, PNG ou WebP e uma legenda WebVTT com o mesmo nome-base do vídeo. Exemplo: `Filmes/Duna (2021).mp4`, `Filmes/Duna (2021).jpg` e `Filmes/Duna (2021).vtt`.
- Para séries, use `Filmes/Séries/Nome da série/S01E03.mp4`.

## Telas

| Player e qualidade | Contas e progresso independente |
| --- | --- |
| ![Player reproduzindo em 360p](docs/midia/player.jpg) | ![Formulário de criação de conta](docs/midia/contas.jpg) |

As mídias de demonstração usam títulos fictícios e um vídeo gerado para teste.

## Estrutura do projeto

| Caminho | Responsabilidade |
| --- | --- |
| `server.mjs` | HTTP, autenticação, catálogo, envio e reprodução |
| `contas.mjs` | Login e cadastro de espectadores |
| `qualidade.mjs` | Inspeção de arquivos, playlists HLS, transcodificação e cache |
| `tmdb.mjs` | Busca e importação de fichas |
| `public/` | Interface em HTML, CSS e JavaScript |
| `docs/midia/` | Prints e vídeo demonstrativo |

Filmes, progresso, senhas, cadastros, credenciais do TMDB e binários locais ficam fora do Git. A biblioteca roda separadamente em cada instalação.

## Créditos

- [FFmpeg](https://ffmpeg.org/) para preparar os vídeos e [hls.js](https://github.com/video-dev/hls.js) para a reprodução HLS nos navegadores que precisam dele.
- This product uses the TMDB API but is not endorsed or certified by TMDB. [The Movie Database](https://www.themoviedb.org)
