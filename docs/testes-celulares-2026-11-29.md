# Teste completo nos celulares — 28-29/11/2026

Poco (Android 16, barra de navegação de 3 botões, 153 px) e A11 (Android 10, lento), contas diferentes, APKs da sprint-3 em ca9a5a4, servidor de mídia pelo ngrok. Agentes dirigiram os aparelhos por adb; capturas em `C:/apks/shots*`, métricas em `C:/apks/metrics`.

## Passou

US-34 workplace com duas contas (convite, edição ao vivo, desfazer compartilhado, conflito, só ver), US-35 (publicar, assinatura verificada, comentário, áudio), US-01 (grade, lista, busca, ordenação, lembrete), US-03 (projeto volta após fechar o app à força), US-02 (preset em lote com desfazer), US-04 (temperatura, cor seletiva, nitidez), US-05 (girar, espelhar, perspectiva), US-06 (pincel, linear, radial, foco, por cor), US-07 (clonar), US-08 (duplicar, ocultar, pintura com opacidade; 501 MB com 5 camadas no Poco), US-09 (retrô, overlays, molduras, luz, dupla exposição), US-10 (texto, seta, colagem), US-12 (comparação), US-13 (estéreo 2:1 + "Ver em 3D"), US-14, US-15 (dividir, quadro a quadro, congelar), US-17 (rampa, time-lapse), US-19 (UI 360), US-20, US-21 (Sépia/P&B ao vivo e na foto), US-22 (temporizador, stop-motion), US-24 (recorte de fundo), US-25 (mensagens sem rosto), US-26, US-27, US-28 (panorama 3000x1000 contínuo), US-29 (legendas: modelo baixado, "sem fala"), US-30 (JPEG/PNG/WebP/HEIC; MP4), US-31 (PSD 2,55 MB em ~13 s), US-32 (QR e marca d'água), US-33 (vídeo com áudio), US-36 (guia dos tutoriais).

Sem material: US-11 (RAW), US-18 (vídeo com giroscópio), rostos reais (US-25).

## Bugs

| # | Onde | Problema |
|---|---|---|
| 1 | Poco/A11 | Botão Exportar fica sob a barra de navegação (folha de exportação da foto; vídeo com "Compressão inteligente" marcada) e não dá para tocar |
| 2 | Poco | Barra de ferramentas do editor de fotos sob a barra de navegação ao abrir a partir da câmera |
| 3 | Poco | Última linha da lista "Publicar uma edição" sob a barra de navegação |
| 4 | Poco | Liquify (empurrar, puxar, girar) não deforma a imagem; o passo é salvo |
| 5 | Poco | Histograma só atualiza ao soltar o slider (RF-047); aba Curvas sem histograma (RF-029) |
| 6 | Poco | Estéreo lado a lado com olhos 4:3 (2,67:1) não é reconhecido; só ~2:1 |
| 7 | Poco | Miniaturas da grade não mudam depois do preset em lote |
| 8 | A11 | Ripple: arrastar a borda esquerda do clipe da direita junto da transição move o clipe, apaga a transição e a prévia fica preta; desfazer não volta a transição; a borda direita do clipe da esquerda não responde |
| 9 | A11 | Exportar GIF falha ("could not show this video") em 240p e 360p |
| 10 | A11 | "Encoder initialization error" com compressão inteligente (reconferir depois do #1) |
| 11 | A11 | Estrelas da avaliação: ~14 ícones, a última cortada, toque não muda a nota |
| 12 | A11 | Filtro "Rascunhos" mostra todos os projetos |
| 13 | A11 | Celular em inglês mostra textos em português; botão alterna EXPORT/EXPORTAR |
| 14 | Poco | Câmera volta para a traseira e para o filtro Original a cada entrada |
| 15 | Poco | AR: tocar sem textura não coloca âncora nem explica por quê |
| 16 | Poco | Lista de membros do workplace desatualizada até reabrir |
| 17 | Poco | "Enviar cópia de um projeto": vários "Foto da câmera" iguais, sem miniatura nem data |
| 18 | Poco | Teclado não fecha ao tocar fora do campo (publicar) |

## Desempenho

| Medida | A11 | Poco |
|---|---|---|
| Abrir o app do zero | 2,9–3,9 s | 1,2 s |
| Editor de fotos, slider | 64% dos quadros travados, 362 MB (195 MB em swap) | — |
| Lista de projetos, rolagem | 25% travados, p99 133 ms | — |
| Editor de vídeo, timeline | 24% travados, p99 250 ms, 357 MB | — |
| Exportar vídeo | 6 s de vídeo 1080p em 32 s | — |
| Enviar cópia ao workplace | — | ~90 s |
| Sincronização ao vivo | A11→Poco ~10 s | Poco→A11 ~3 s |

## Reteste do build fix4 (368e8d9), 29/11 à tarde

- A11: as estrelas para dar nota funcionam. Tocar na 4ª preenche 4 e tocar na 2ª volta para 2 (#11 fechado). A linha "Collaboration" da Conta aparece traduzida.
- A11 saindo da conta sozinho: não se repetiu. A sessão continuou depois de abrir o workplace, abrir um projeto dele, fechar o app à força e reabrir, e o logcat não tem erro de autenticação. A causa provável é o app ser morto durante a renovação do token. Na reabertura ele reapresenta um refresh token já usado e o Supabase encerra a sessão. Se acontecer de novo, aumentar o "Refresh token reuse interval" no painel do Supabase.
- Cadastro: voltou a usar só o link por e-mail. Não foi testado no aparelho, porque isso exigiria criar uma conta real.
- Pequeno: "1 reviews" no singular.
