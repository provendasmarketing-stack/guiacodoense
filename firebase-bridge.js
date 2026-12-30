(function() {
  var config = window.GUIA_FIREBASE_CONFIG || {};
  var collections = window.GUIA_FIREBASE_COLLECTIONS || {};
  var requiredKeys = ["apiKey", "authDomain", "projectId", "appId"];
  var configured = requiredKeys.every(function(key) {
    var value = config[key];
    return value && String(value).indexOf("COLE_AQUI") === -1;
  });
  var sdkAvailable = !!window.firebase;

  var bridge = {
    isConfigured: function() {
      return configured && sdkAvailable;
    },
    getConfigError: function() {
      if (!configured) {
        return "Firebase ainda nao foi configurado. Preencha o arquivo firebase-config.js.";
      }
      if (!sdkAvailable) {
        return "Firebase nao carregou. Verifique a conexao com a internet e tente atualizar a pagina.";
      }
      return "Firebase ainda nao foi configurado. Preencha o arquivo firebase-config.js.";
    }
  };

  if (!configured || !sdkAvailable) {
    window.guiaFirebase = bridge;
    return;
  }

  var app = firebase.apps && firebase.apps.length ? firebase.app() : firebase.initializeApp(config);
  var auth = app.auth();
  var db = app.firestore();
  // Mensagens automaticas do Firebase (confirmacao e senha) em portugues.
  auth.languageCode = "pt-BR";
  collections.empresasContatos = collections.empresasContatos || "empresas_contatos";
  collections.vagas = collections.vagas || "vagas";
  collections.ofertas = collections.ofertas || "ofertas";
  collections.avaliacoes = collections.avaliacoes || "avaliacoes";
  collections.notasEmpresas = collections.notasEmpresas || "notas_empresas";
  var adminEmails = (window.GUIA_ADMIN_EMAILS || []).map(function(email) {
    return String(email || "").trim().toLowerCase();
  }).filter(Boolean);

  function nowServer() {
    return firebase.firestore.FieldValue.serverTimestamp();
  }

  function normalizeSnapshot(doc) {
    var data = doc.data() || {};
    data.id = doc.id;
    return data;
  }

  // Copia temporaria das listas publicas no navegador, para poupar a cota gratuita de leituras.
  // So guarda dados que qualquer visitante ja pode ler.
  var MEMORIA = "guia_lista_";
  var MINUTO = 60 * 1000;
  var LIMITE_RESERVA = 24 * 60 * MINUTO;

  function lerMemoria(nome, validade) {
    try {
      var item = JSON.parse(localStorage.getItem(MEMORIA + nome) || "null");
      var idade = item ? Date.now() - item.em : -1;
      return idade >= 0 && idade < validade ? item : null;
    } catch (error) {
      return null;
    }
  }

  function gravarMemoria(nome, dados, em) {
    try {
      localStorage.setItem(MEMORIA + nome, JSON.stringify({ em: em || Date.now(), dados: dados }));
    } catch (error) {
      // Sem espaco no navegador, a lista so deixa de ser reaproveitada.
    }
  }

  function limparMemoria() {
    try {
      ["empresas", "vagas", "ofertas"].forEach(function(nome) {
        localStorage.removeItem(MEMORIA + nome);
      });
    } catch (error) {}
  }

  function comMemoria(nome, minutos, buscar) {
    var guardado = lerMemoria(nome, minutos * MINUTO);
    if (guardado) return Promise.resolve(guardado.dados);
    var busca = buscar().then(function(dados) {
      gravarMemoria(nome, dados);
      return dados;
    });
    // Com copia de reserva, nao espera para sempre por um banco que nao responde.
    if (lerMemoria(nome, LIMITE_RESERVA)) {
      busca = Promise.race([busca, new Promise(function(resolve, reject) {
        setTimeout(function() { reject(new Error("Tempo esgotado.")); }, 8000);
      })]);
    }
    return busca.catch(function(error) {
      // Se o banco falhar ou a cota do dia acabar, mostra a ultima copia de ate 24 horas.
      var reserva = lerMemoria(nome, LIMITE_RESERVA);
      if (!reserva) throw error;
      console.error("Lista de " + nome + " veio da copia guardada:", error);
      return reserva.dados;
    });
  }

  // Limpa as copias depois de uma alteracao feita neste navegador.
  function depoisDeAlterar(resultado) {
    limparMemoria();
    return resultado;
  }

  function ensureConfigured() {
    if (!configured || !sdkAvailable) {
      throw new Error(bridge.getConfigError());
    }
  }

  function getAuthUserAtual() {
    if (auth.currentUser) {
      return Promise.resolve(auth.currentUser);
    }

    return new Promise(function(resolve) {
      var encerrado = false;
      var timeout = setTimeout(function() {
        if (encerrado) return;
        encerrado = true;
        resolve(auth.currentUser || null);
      }, 2500);

      var unsubscribe = auth.onAuthStateChanged(function(user) {
        if (encerrado) return;
        encerrado = true;
        clearTimeout(timeout);
        if (typeof unsubscribe === "function") unsubscribe();
        resolve(user || null);
      });
    });
  }

  function isAdminEmail(email) {
    return !!email && adminEmails.indexOf(String(email).trim().toLowerCase()) > -1;
  }

  function normalizeEmail(email) {
    return String(email || "").trim().toLowerCase();
  }

  function limparCadastroAuthCriado(user, originalError) {
    var devolverErroOriginal = function() {
      return auth.signOut().catch(function() {}).then(function() {
        throw originalError;
      });
    };

    if (user && typeof user.delete === "function") {
      return user.delete().catch(function() {}).then(devolverErroOriginal);
    }

    return devolverErroOriginal();
  }

  function mapEmpresa(doc, fallbackEmail) {
    var data = doc ? normalizeSnapshot(doc) : {};
    if (fallbackEmail && !data.email) {
      data.email = fallbackEmail;
    }
    return data;
  }

  // Cadastros antigos tem ID diferente da conta e sao achados pelo e-mail do contato privado.
  // A busca em "empresas" so serve aos que ainda nao passaram pela limpeza de e-mails.
  function buscarEmpresaAntigaRef(email) {
    if (!email) return Promise.resolve(null);
    return db.collection(collections.empresasContatos).where("email", "==", email).limit(1).get()
      .then(function(contatos) {
        if (!contatos.empty) return db.collection(collections.empresas).doc(contatos.docs[0].id);
        return db.collection(collections.empresas).where("email", "==", email).limit(1).get()
          .then(function(snapshot) {
            return snapshot.empty ? null : snapshot.docs[0].ref;
          });
      });
  }

  function buscarEmpresaPorUid(uid, emailFallback) {
    return buscarEmpresaDocRefPorUid(uid, emailFallback).then(function(ref) {
      if (!ref) return null;
      return ref.get().then(function(doc) {
        return doc.exists ? mapEmpresa(doc, emailFallback) : null;
      });
    });
  }

  function buscarEmpresaDocRefPorUid(uid, emailFallback) {
    var docRef = db.collection(collections.empresas).doc(uid);

    return docRef.get().then(function(doc) {
      if (doc.exists) {
        return docRef;
      }

      return buscarEmpresaAntigaRef(emailFallback);
    });
  }

  function mapUsuario(doc, fallbackEmail) {
    var data = doc ? normalizeSnapshot(doc) : {};
    if (fallbackEmail && !data.email) {
      data.email = fallbackEmail;
    }
    return data;
  }

  function buscarUsuarioPorUid(uid, emailFallback) {
    return db.collection(collections.usuarios).doc(uid).get().then(function(doc) {
      if (doc.exists) {
        return mapUsuario(doc, emailFallback);
      }

      return db.collection(collections.usuarios)
        .where("email", "==", emailFallback || "")
        .limit(1)
        .get()
        .then(function(snapshot) {
          if (snapshot.empty) {
            return null;
          }

          return mapUsuario(snapshot.docs[0], emailFallback);
        });
    });
  }

  function stamp(item) {
    var value = item && (item.createdAt || item.atualizadoEm);
    if (value && typeof value.toMillis === "function") {
      return value.toMillis();
    }
    if (value && typeof value.seconds === "number") {
      return value.seconds * 1000;
    }
    return 0;
  }

  function ordenarRecentes(lista) {
    return lista.sort(function(a, b) {
      return stamp(b) - stamp(a);
    });
  }

  function erroEmpresaNaoAutenticada() {
    var error = new Error("Empresa nao autenticada.");
    error.code = "empresa/not-authenticated";
    return error;
  }

  function getEmpresaLogadaObrigatoria() {
    if (!auth.currentUser) {
      return Promise.reject(erroEmpresaNaoAutenticada());
    }

    return buscarEmpresaPorUid(auth.currentUser.uid, auth.currentUser.email)
      .then(function(empresa) {
        if (!empresa) {
          var error = new Error("Empresa nao encontrada.");
          error.code = "empresa/not-found";
          throw error;
        }

        if (!empresa.aprovado) {
          var notApproved = new Error("Empresa ainda nao aprovada.");
          notApproved.code = "empresa/not-approved";
          throw notApproved;
        }

        return empresa;
      });
  }

  function dadosEmpresaResumo(empresa) {
    return {
      empresaId: empresa.id || auth.currentUser.uid,
      empresaAuthUid: auth.currentUser.uid,
      empresaNome: empresa.nome || "Minha empresa",
      empresaWhatsapp: empresa.whatsapp || "",
      empresaCategoria: empresa.categoria || "",
      empresaAprovada: !!empresa.aprovado
    };
  }

  function limparPayloadVaga(dados) {
    return {
      titulo: String(dados && dados.titulo || "").trim(),
      contrato: String(dados && dados.contrato || "").trim(),
      salario: String(dados && dados.salario || "").trim(),
      turno: String(dados && dados.turno || "").trim(),
      descricao: String(dados && dados.descricao || "").trim(),
      ativa: dados && dados.ativa === false ? false : true,
      aprovado: dados && dados.aprovado === false ? false : true,
      icone: String(dados && dados.icone || "💼").trim()
    };
  }

  function limparPayloadOferta(dados) {
    return {
      titulo: String(dados && dados.titulo || "").trim(),
      icone: String(dados && dados.icone || "🔥").trim(),
      precoOriginal: Number(dados && dados.precoOriginal) || 0,
      precoPromocional: Number(dados && dados.precoPromocional) || 0,
      descricao: String(dados && dados.descricao || "").trim(),
      validade: String(dados && dados.validade || "").trim(),
      ativa: dados && dados.ativa === false ? false : true,
      aprovado: dados && dados.aprovado === false ? false : true
    };
  }

  function garantirDonoDocumento(collectionName, docId) {
    if (!auth.currentUser) {
      return Promise.reject(erroEmpresaNaoAutenticada());
    }

    return db.collection(collectionName).doc(docId).get().then(function(doc) {
      if (!doc.exists) {
        var notFound = new Error("Documento nao encontrado.");
        notFound.code = "doc/not-found";
        throw notFound;
      }

      var data = doc.data() || {};
      if (data.empresaAuthUid !== auth.currentUser.uid) {
        var denied = new Error("Acesso negado.");
        denied.code = "permission/denied";
        throw denied;
      }

      return doc.ref;
    });
  }

  function buscarUsuarioDocRefPorUid(uid, emailFallback) {
    var docRef = db.collection(collections.usuarios).doc(uid);

    return docRef.get().then(function(doc) {
      if (doc.exists) {
        return docRef;
      }

      return db.collection(collections.usuarios)
        .where("email", "==", emailFallback || "")
        .limit(1)
        .get()
        .then(function(snapshot) {
          if (snapshot.empty) {
            return null;
          }

          return snapshot.docs[0].ref;
        });
    });
  }

  bridge.carregarEmpresasAprovadas = function() {
    ensureConfigured();
    return comMemoria("empresas", 10, buscarEmpresasAprovadas);
  };

  function buscarEmpresasAprovadas() {
    return db.collection(collections.empresas)
      .where("aprovado", "==", true)
      .get()
      .then(function(snapshot) {
        var lista = snapshot.docs.map(normalizeSnapshot);
        lista.sort(function(a, b) {
          if (!!a.premium !== !!b.premium) {
            return a.premium ? -1 : 1;
          }

          var nomeA = (a.nome || "").toLowerCase();
          var nomeB = (b.nome || "").toLowerCase();
          return nomeA.localeCompare(nomeB);
        });
        return lista;
      });
  }

  bridge.isAdminEmail = function(email) {
    return isAdminEmail(email);
  };

  // A conta ja esta salva neste ponto: falha ou demora no envio nunca desfaz o cadastro.
  function enviarConfirmacao(user) {
    var envio = Promise.resolve().then(function() {
      return user.sendEmailVerification();
    }).then(function() { return true; }).catch(function(error) {
      console.error("Cadastro salvo, mas a confirmacao de e-mail nao foi enviada:", error);
      return false;
    });
    var limite = new Promise(function(resolve) {
      setTimeout(function() { resolve(false); }, 8000);
    });
    return Promise.race([envio, limite]);
  }

  // Aviso das contas ainda sem e-mail confirmado. So orienta: nada fica bloqueado.
  bridge.mostrarConfirmacaoEmail = function(caixa) {
    var user = auth.currentUser;
    caixa.textContent = "";
    caixa.style.display = "none";
    if (!user || user.emailVerified) return;

    function criar(tag, texto, estilo) {
      var el = document.createElement(tag);
      el.textContent = texto;
      el.style.cssText = estilo;
      return el;
    }

    var botao = "border-radius:9px;padding:10px 14px;margin:10px 8px 0 0;font:600 13px 'DM Sans',sans-serif;cursor:pointer;border:1px solid #1a6b3c;";
    var titulo = criar("strong", "Confirme seu e-mail", "display:block;margin-bottom:4px");
    var texto = criar("div", "A confirmação de " + user.email + " é feita por um link enviado por e-mail. Se ele não chegou, veja o spam ou peça um novo. Enquanto isso, você pode usar sua conta normalmente.", "overflow-wrap:anywhere");
    var jaConfirmei = criar("button", "Já confirmei", botao + "background:#1a6b3c;color:#fff");
    var reenviar = criar("button", "Enviar novo link", botao + "background:#fff;color:#1a6b3c");
    var resposta = criar("div", "", "margin-top:8px;font-weight:600");
    jaConfirmei.type = "button";
    reenviar.type = "button";
    resposta.setAttribute("role", "status");

    jaConfirmei.onclick = function() {
      jaConfirmei.disabled = true;
      user.reload().then(function() {
        if (auth.currentUser && auth.currentUser.emailVerified) {
          caixa.textContent = "E-mail confirmado. Obrigado!";
          return;
        }
        resposta.textContent = "Ainda não recebemos a confirmação. Abra o link do e-mail e tente de novo.";
      }).catch(function() {
        resposta.textContent = "Não foi possível verificar agora. Tente novamente em instantes.";
      }).then(function() { jaConfirmei.disabled = false; });
    };

    reenviar.onclick = function() {
      reenviar.disabled = true;
      user.sendEmailVerification().then(function() {
        resposta.textContent = "Novo link enviado. Confira também o spam.";
        // Espera antes de permitir outro envio, para poupar a cota diaria.
        setTimeout(function() { reenviar.disabled = false; }, 60000);
      }).catch(function(error) {
        reenviar.disabled = false;
        resposta.textContent = error && error.code === "auth/too-many-requests"
          ? "Muitos pedidos seguidos. Aguarde alguns minutos."
          : "Não foi possível enviar agora. Tente novamente em instantes.";
      });
    };

    [titulo, texto, jaConfirmei, reenviar, resposta].forEach(function(el) { caixa.appendChild(el); });
    caixa.style.cssText = "display:block;background:#fff8e8;border:1px solid #e8a838;border-radius:12px;padding:14px 16px;margin-bottom:18px;font-size:14px;line-height:1.5;color:#1a2e22";
  };

  bridge.registrarEmpresa = function(dados, senha) {
    ensureConfigured();

    var email = normalizeEmail(dados.email);
    var planoInteresse = String(dados.plano || "").trim();

    // O plano pago desejado vira um pedido comercial; a empresa sempre comeca no Basico.
    // Uma falha aqui nao pode desfazer o cadastro que ja foi salvo.
    function guardarInteresse(empresaId) {
      if (!planoInteresse || planoInteresse === "Básico (Grátis)") return Promise.resolve();
      return bridge.registrarInteressePlano({
        empresaId: empresaId,
        empresaNome: dados.nome || "",
        email: email,
        whatsapp: dados.whatsapp || "",
        plano: planoInteresse,
        origem: "cadastro_empresa"
      }).catch(function(error) {
        console.error("Cadastro salvo, mas o interesse no plano nao foi registrado:", error);
      });
    }

    return auth.createUserWithEmailAndPassword(email, senha)
      .then(function(cred) {
        var payload = Object.assign({}, dados, {
          authUid: cred.user.uid,
          aprovado: false,
          premium: false,
          plano: "Básico (Grátis)",
          createdAt: nowServer(),
          atualizadoEm: nowServer()
        });

        delete payload.senha;
        delete payload.email;

        // A empresa aprovada e publica; o e-mail de login vai para o contato privado.
        var batch = db.batch();
        batch.set(db.collection(collections.empresasContatos).doc(cred.user.uid), {
          email: normalizeEmail(cred.user.email || email),
          atualizadoEm: nowServer()
        });
        batch.set(db.collection(collections.empresas).doc(cred.user.uid), payload);

        return batch.commit()
          .then(function() {
            return guardarInteresse(cred.user.uid);
          })
          .then(function() {
            return enviarConfirmacao(cred.user);
          })
          .then(function(enviada) {
            // Continua conectada: o painel abre na hora e a aprovacao so libera a exibicao publica.
            return { id: cred.user.uid, confirmacaoEnviada: enviada };
          })
          .catch(function(error) {
            return limparCadastroAuthCriado(cred.user, error);
          });
      });
  };

  bridge.registrarUsuario = function(dados) {
    ensureConfigured();

    var email = normalizeEmail(dados.email);

    return auth.createUserWithEmailAndPassword(email, dados.senha)
      .then(function(cred) {
        var payload = Object.assign({}, dados, {
          email: email,
          authUid: cred.user.uid,
          createdAt: nowServer(),
          atualizadoEm: nowServer()
        });

        delete payload.senha;
        delete payload.aprovado;

        return db.collection(collections.usuarios).doc(cred.user.uid).set(payload)
          .then(function() {
            return enviarConfirmacao(cred.user);
          })
          .then(function(enviada) {
            return Object.assign({}, payload, { id: cred.user.uid, confirmacaoEnviada: enviada });
          })
          .catch(function(error) {
            return limparCadastroAuthCriado(cred.user, error);
          });
      });
  };

  bridge.criarCheckout = async function(empresaId, planId) {
    ensureConfigured();
    var settings = window.GUIA_ASSINATURAS || {};
    if (!settings.enabled || !settings.checkoutEndpoint) throw new Error("Assinaturas online ainda não estão disponíveis.");
    var user = await getAuthUserAtual();
    if (!user) throw new Error("Entre novamente na sua conta.");
    var endpoint = new URL(settings.checkoutEndpoint);
    var local = endpoint.hostname === "127.0.0.1" || endpoint.hostname === "localhost";
    if (endpoint.protocol !== "https:" && !(local && endpoint.protocol === "http:")) throw new Error("Endereço de checkout inválido.");
    var response = await fetch(endpoint.href, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + await user.getIdToken() },
      body: JSON.stringify({ empresaId: empresaId, planId: planId })
    });
    var result = await response.json();
    if (!response.ok) throw new Error(result.error || "Não foi possível abrir o checkout.");
    var url = new URL(result.url);
    if (url.protocol !== "https:" || url.hostname !== "www.mercadopago.com.br" || url.username || url.password) throw new Error("Link de pagamento inválido.");
    return url.href;
  };

  bridge.observarPlanoEmpresa = function(empresaId, callback, onError) {
    ensureConfigured();
    return db.collection(collections.empresas).doc(empresaId).onSnapshot(function(doc) {
      if (doc.exists) callback(normalizeSnapshot(doc));
    }, onError);
  };

  bridge.registrarInteressePlano = function(dados) {
    ensureConfigured();

    var payload = Object.assign({}, dados, {
      createdAt: nowServer(),
      atualizadoEm: nowServer()
    });

    return db.collection(collections.interessesPlanos).add(payload);
  };

  bridge.registrarCandidatura = function(dados) {
    ensureConfigured();

    return getAuthUserAtual().then(function(user) {
      if (!user) {
        var authError = new Error("Usuario nao autenticado.");
        authError.code = "unauthenticated";
        throw authError;
      }

      var vagaId = String(dados && dados.vagaId || "").trim();
      function vagaIndisponivel() {
        var error = new Error("Esta vaga nao esta disponivel para candidaturas. Atualize a pagina.");
        error.code = "candidatura/vaga-indisponivel";
        return error;
      }
      if (!vagaId || vagaId.indexOf("/") !== -1) throw vagaIndisponivel();

      return db.collection(collections.vagas).doc(vagaId).get().then(function(doc) {
        var vaga = doc.exists ? doc.data() : null;
        if (!vaga || vaga.ativa !== true || vaga.aprovado !== true ||
            vaga.empresaAprovada !== true || !vaga.empresaId || !vaga.empresaAuthUid) {
          throw vagaIndisponivel();
        }
        if (!auth.currentUser || auth.currentUser.uid !== user.uid) {
          var error = new Error("Sua sessao mudou. Entre novamente para enviar a candidatura.");
          error.code = "auth/user-token-expired";
          throw error;
        }
        // O destino vem da vaga salva, nao de uma copia antiga da home.
        var payload = Object.assign({}, dados, {
          vagaId: doc.id,
          vaga: vaga.titulo || "",
          empresa: vaga.empresaNome || "",
          empresaId: vaga.empresaId,
          empresaAuthUid: vaga.empresaAuthUid,
          usuarioAuthUid: user.uid,
          usuarioEmail: user.email || (dados && dados.usuarioEmail || ""),
          createdAt: nowServer(),
          atualizadoEm: nowServer()
        });
        return db.collection(collections.candidaturas).add(payload);
      });
    });
  };

  bridge.listarCandidaturasEmpresa = function() {
    ensureConfigured();

    if (!auth.currentUser) {
      return Promise.reject(erroEmpresaNaoAutenticada());
    }

    return db.collection(collections.candidaturas)
      .where("empresaAuthUid", "==", auth.currentUser.uid)
      .get()
      .then(function(snapshot) {
        return ordenarRecentes(snapshot.docs.map(normalizeSnapshot));
      });
  };

  bridge.registrarAvaliacao = function(dados) {
    ensureConfigured();

    var comentario = String(dados && dados.comentario || "").trim().slice(0, 90);
    var nota = Math.max(1, Math.min(5, Math.round(Number(dados && dados.nota)) || 1));
    var empresaId = String(dados && dados.empresaId || "").trim();

    return getAuthUserAtual().then(function(user) {
      if (!user) {
        var authError = new Error("Usuario nao autenticado.");
        authError.code = "unauthenticated";
        throw authError;
      }
      if (!empresaId || empresaId.indexOf("/") !== -1) {
        throw new Error("Empresa invalida.");
      }

      var docId = empresaId + "_" + user.uid;
      var notaRef = db.collection(collections.notasEmpresas).doc(docId);

      return Promise.all([
        db.collection(collections.empresas).doc(empresaId).get(),
        notaRef.get()
      ]).then(function(resultados) {
        var doc = resultados[0];
        var anterior = resultados[1].exists ? Number(resultados[1].data().nota) : 0;
        if (!doc.exists) throw new Error("Empresa nao encontrada.");
        var empresa = doc.data() || {};
        var batch = db.batch();

        batch.set(db.collection(collections.avaliacoes).doc(docId), {
          empresaId: empresaId,
          empresaAuthUid: empresa.authUid || empresaId,
          empresaNome: empresa.nome || "",
          usuarioAuthUid: user.uid,
          usuarioNome: String(dados.usuarioNome || "Cliente"),
          usuarioEmail: user.email || "",
          origem: String(dados.origem || "home"),
          nota: nota,
          comentario: comentario,
          createdAt: nowServer(),
          atualizadoEm: nowServer()
        });
        // Copia publica: apenas a nota, sem dados de quem avaliou.
        batch.set(notaRef, {
          empresaId: empresaId,
          nota: nota,
          atualizadoEm: nowServer()
        });
        return batch.commit().then(function() {
          ajustarNotaGuardada(empresaId, nota, anterior);
        });
      });
    });
  };

  // Retorna { empresaId: { soma, total } } para calcular a media na home.
  bridge.carregarNotasPublicas = function() {
    ensureConfigured();
    return comMemoria("notas", 60, buscarNotasPublicas);
  };

  // Ajusta a copia guardada com a nota recem-enviada, sem reler todas.
  function ajustarNotaGuardada(empresaId, nota, anterior) {
    var guardado = lerMemoria("notas", 60 * MINUTO);
    if (!guardado) return;
    var resumo = guardado.dados[empresaId] || (guardado.dados[empresaId] = { soma: 0, total: 0 });
    if (anterior && resumo.total) {
      resumo.soma += nota - anterior;
    } else {
      resumo.soma += nota;
      resumo.total += 1;
    }
    gravarMemoria("notas", guardado.dados, guardado.em);
  }

  function buscarNotasPublicas() {
    return db.collection(collections.notasEmpresas).get().then(function(snapshot) {
      var notas = {};
      snapshot.docs.forEach(function(doc) {
        var item = doc.data() || {};
        var nota = Number(item.nota);
        if (!item.empresaId || !(nota >= 1 && nota <= 5)) return;
        var resumo = notas[item.empresaId] || (notas[item.empresaId] = { soma: 0, total: 0 });
        resumo.soma += nota;
        resumo.total += 1;
      });
      return notas;
    });
  }

  bridge.listarAvaliacoesEmpresa = function() {
    ensureConfigured();

    if (!auth.currentUser) {
      return Promise.reject(erroEmpresaNaoAutenticada());
    }

    return db.collection(collections.avaliacoes)
      .where("empresaAuthUid", "==", auth.currentUser.uid)
      .get()
      .then(function(snapshot) {
        return ordenarRecentes(snapshot.docs.map(normalizeSnapshot));
      });
  };

  bridge.listarVagasEmpresa = function() {
    ensureConfigured();

    if (!auth.currentUser) {
      return Promise.reject(erroEmpresaNaoAutenticada());
    }

    return db.collection(collections.vagas)
      .where("empresaAuthUid", "==", auth.currentUser.uid)
      .get()
      .then(function(snapshot) {
        return ordenarRecentes(snapshot.docs.map(normalizeSnapshot));
      });
  };

  bridge.criarVagaEmpresa = function(dados) {
    ensureConfigured();

    return getEmpresaLogadaObrigatoria().then(function(empresa) {
      var payload = Object.assign(
        {},
        dadosEmpresaResumo(empresa),
        limparPayloadVaga(dados),
        {
          createdAt: nowServer(),
          atualizadoEm: nowServer()
        }
      );

      return db.collection(collections.vagas).add(payload).then(depoisDeAlterar).then(function(docRef) {
        return docRef.get().then(normalizeSnapshot);
      });
    });
  };

  bridge.atualizarVagaEmpresa = function(vagaId, dados) {
    ensureConfigured();

    return garantirDonoDocumento(collections.vagas, vagaId).then(function(docRef) {
      var payload = Object.assign({}, limparPayloadVaga(dados), {
        atualizadoEm: nowServer()
      });

      delete payload.empresaId;
      delete payload.empresaAuthUid;
      delete payload.empresaNome;
      delete payload.empresaEmail;
      delete payload.empresaWhatsapp;
      delete payload.empresaCategoria;
      delete payload.empresaAprovada;

      return docRef.set(payload, { merge: true }).then(depoisDeAlterar).then(function() {
        return docRef.get().then(normalizeSnapshot);
      });
    });
  };

  bridge.removerVagaEmpresa = function(vagaId) {
    ensureConfigured();

    return garantirDonoDocumento(collections.vagas, vagaId).then(function(docRef) {
      return docRef.set({
        ativa: false,
        atualizadoEm: nowServer()
      }, { merge: true }).then(depoisDeAlterar);
    });
  };

  bridge.listarOfertasEmpresa = function() {
    ensureConfigured();

    if (!auth.currentUser) {
      return Promise.reject(erroEmpresaNaoAutenticada());
    }

    return db.collection(collections.ofertas)
      .where("empresaAuthUid", "==", auth.currentUser.uid)
      .get()
      .then(function(snapshot) {
        return ordenarRecentes(snapshot.docs.map(normalizeSnapshot));
      });
  };

  bridge.criarOfertaEmpresa = function(dados) {
    ensureConfigured();

    return getEmpresaLogadaObrigatoria().then(function(empresa) {
      var payload = Object.assign(
        {},
        dadosEmpresaResumo(empresa),
        limparPayloadOferta(dados),
        {
          createdAt: nowServer(),
          atualizadoEm: nowServer()
        }
      );

      return db.collection(collections.ofertas).add(payload).then(depoisDeAlterar).then(function(docRef) {
        return docRef.get().then(normalizeSnapshot);
      });
    });
  };

  bridge.atualizarOfertaEmpresa = function(ofertaId, dados) {
    ensureConfigured();

    return garantirDonoDocumento(collections.ofertas, ofertaId).then(function(docRef) {
      var payload = Object.assign({}, limparPayloadOferta(dados), {
        atualizadoEm: nowServer()
      });

      delete payload.empresaId;
      delete payload.empresaAuthUid;
      delete payload.empresaNome;
      delete payload.empresaEmail;
      delete payload.empresaWhatsapp;
      delete payload.empresaCategoria;
      delete payload.empresaAprovada;

      return docRef.set(payload, { merge: true }).then(depoisDeAlterar).then(function() {
        return docRef.get().then(normalizeSnapshot);
      });
    });
  };

  bridge.removerOfertaEmpresa = function(ofertaId) {
    ensureConfigured();

    return garantirDonoDocumento(collections.ofertas, ofertaId).then(function(docRef) {
      return docRef.set({
        ativa: false,
        atualizadoEm: nowServer()
      }, { merge: true }).then(depoisDeAlterar);
    });
  };

  bridge.carregarVagasPublicas = function() {
    ensureConfigured();

    return comMemoria("vagas", 10, function() {
      return db.collection(collections.vagas)
        .where("ativa", "==", true)
        .where("aprovado", "==", true)
        .where("empresaAprovada", "==", true)
        .get()
        .then(function(snapshot) {
          return ordenarRecentes(snapshot.docs.map(normalizeSnapshot));
        });
    });
  };

  bridge.carregarOfertasPublicas = function() {
    ensureConfigured();

    return comMemoria("ofertas", 10, function() {
      return db.collection(collections.ofertas)
        .where("ativa", "==", true)
        .where("aprovado", "==", true)
        .where("empresaAprovada", "==", true)
        .get()
        .then(function(snapshot) {
          return ordenarRecentes(snapshot.docs.map(normalizeSnapshot));
        });
    });
  };

  bridge.signInEmpresa = function(email, senha, lembrar) {
    ensureConfigured();

    var persistence = lembrar
      ? firebase.auth.Auth.Persistence.LOCAL
      : firebase.auth.Auth.Persistence.SESSION;

    return auth.setPersistence(persistence)
      .then(function() {
        return auth.signInWithEmailAndPassword(email, senha);
      })
      .then(function(cred) {
        return buscarEmpresaPorUid(cred.user.uid, cred.user.email || email).then(function(empresa) {
          if (!empresa) {
            return auth.signOut().then(function() {
              var error = new Error("Empresa nao encontrada.");
              error.code = "empresa/not-found";
              throw error;
            });
          }

          return empresa;
        });
      });
  };

  bridge.getEmpresaAtual = function() {
    ensureConfigured();

    if (!auth.currentUser) {
      return Promise.resolve(null);
    }

    return buscarEmpresaPorUid(auth.currentUser.uid, auth.currentUser.email);
  };

  bridge.atualizarEmpresaAtual = function(dados) {
    ensureConfigured();

    if (!auth.currentUser) {
      return Promise.reject(new Error("Empresa nao autenticada."));
    }

    return buscarEmpresaDocRefPorUid(auth.currentUser.uid, auth.currentUser.email)
      .then(function(docRef) {
        if (!docRef) {
          var error = new Error("Empresa nao encontrada.");
          error.code = "empresa/not-found";
          throw error;
        }

        var payload = Object.assign({}, dados, {
          atualizadoEm: nowServer()
        });

        delete payload.senha;
        delete payload.email;
        delete payload.authUid;
        delete payload.aprovado;
        delete payload.premium;
        delete payload.plano;

        return docRef.set(payload, { merge: true });
      })
      .then(function() {
        limparMemoria();
        return buscarEmpresaPorUid(auth.currentUser.uid, auth.currentUser.email);
      });
  };

  bridge.signInUsuario = function(email, senha, lembrar) {
    ensureConfigured();

    var persistence = lembrar
      ? firebase.auth.Auth.Persistence.LOCAL
      : firebase.auth.Auth.Persistence.SESSION;

    return auth.setPersistence(persistence)
      .then(function() {
        return auth.signInWithEmailAndPassword(email, senha);
      })
      .then(function(cred) {
        return buscarUsuarioPorUid(cred.user.uid, cred.user.email || email).then(function(usuario) {
          if (!usuario) {
            return auth.signOut().then(function() {
              var error = new Error("Usuario nao encontrado.");
              error.code = "usuario/not-found";
              throw error;
            });
          }

          return usuario;
        });
      });
  };

  bridge.getUsuarioAtual = function() {
    ensureConfigured();

    return getAuthUserAtual().then(function(user) {
      if (!user) {
        return null;
      }

      return buscarUsuarioPorUid(user.uid, user.email);
    });
  };

  bridge.atualizarUsuarioAtual = function(dados) {
    ensureConfigured();

    if (!auth.currentUser) {
      return Promise.reject(new Error("Usuario nao autenticado."));
    }

    return buscarUsuarioDocRefPorUid(auth.currentUser.uid, auth.currentUser.email)
      .then(function(docRef) {
        if (!docRef) {
          var error = new Error("Usuario nao encontrado.");
          error.code = "usuario/not-found";
          throw error;
        }

        var payload = {
          nome: String(dados && dados.nome || "").trim(),
          whatsapp: String(dados && dados.whatsapp || "").replace(/\D/g, ""),
          tipo: dados && dados.tipo ? dados.tipo : "pessoa_fisica",
          atualizadoEm: nowServer()
        };

        return docRef.set(payload, { merge: true });
      })
      .then(function() {
        return buscarUsuarioPorUid(auth.currentUser.uid, auth.currentUser.email);
      });
  };

  bridge.observarUsuarioLogado = function(callback) {
    ensureConfigured();

    return auth.onAuthStateChanged(function(user) {
      if (!user) {
        callback(null, null);
        return;
      }

      buscarUsuarioPorUid(user.uid, user.email)
        .then(function(usuario) {
          callback(usuario, user);
        })
        .catch(function(error) {
          callback(null, user, error);
        });
    });
  };

  bridge.signInGestor = function(email, senha, lembrar) {
    ensureConfigured();

    var persistence = lembrar
      ? firebase.auth.Auth.Persistence.LOCAL
      : firebase.auth.Auth.Persistence.SESSION;

    return auth.setPersistence(persistence)
      .then(function() {
        return auth.signInWithEmailAndPassword(email, senha);
      })
      .then(function(cred) {
        var userEmail = cred.user && cred.user.email ? cred.user.email : email;
        if (!isAdminEmail(userEmail)) {
          return auth.signOut().then(function() {
            var error = new Error("Acesso de gestor nao autorizado.");
            error.code = "admin/not-allowed";
            throw error;
          });
        }

        return {
          uid: cred.user.uid,
          email: userEmail
        };
      });
  };

  bridge.observarEmpresaLogada = function(callback) {
    ensureConfigured();

    return auth.onAuthStateChanged(function(user) {
      if (!user) {
        callback(null, null);
        return;
      }

      buscarEmpresaPorUid(user.uid, user.email)
        .then(function(empresa) {
          callback(empresa, user);
        })
        .catch(function(error) {
          callback(null, user, error);
        });
    });
  };

  bridge.observarGestorLogado = function(callback) {
    ensureConfigured();

    return auth.onAuthStateChanged(function(user) {
      if (!user || !isAdminEmail(user.email)) {
        callback(null, user || null);
        return;
      }

      callback({
        uid: user.uid,
        email: user.email
      }, user);
    });
  };

  bridge.listarEmpresasGestor = function() {
    ensureConfigured();

    // Sem os contatos a lista ainda abre, so que sem os e-mails.
    var contatos = db.collection(collections.empresasContatos).get().catch(function(error) {
      console.error("Nao foi possivel carregar os e-mails das empresas:", error);
      return { docs: [] };
    });

    return Promise.all([db.collection(collections.empresas).get(), contatos])
      .then(function(resultados) {
        var emails = {};
        resultados[1].docs.forEach(function(doc) { emails[doc.id] = doc.data().email; });
        var lista = resultados[0].docs.map(function(doc) {
          return mapEmpresa(doc, emails[doc.id]);
        });
        lista.sort(function(a, b) {
          function stamp(item) {
            var value = item && item.createdAt;
            if (value && typeof value.toMillis === "function") {
              return value.toMillis();
            }
            if (value && typeof value.seconds === "number") {
              return value.seconds * 1000;
            }
            return 0;
          }
          return stamp(b) - stamp(a);
        });
        return lista;
      });
  };

  // Cadastros feitos antes da mudanca ainda guardam o e-mail em documentos publicos.
  function buscarEmailsPublicos() {
    return Promise.all([collections.empresas, collections.vagas, collections.ofertas].map(function(nome) {
      return db.collection(nome).get();
    })).then(function(resultados) {
      function comCampo(snapshot, campo) {
        return snapshot.docs.filter(function(doc) {
          return Object.prototype.hasOwnProperty.call(doc.data(), campo);
        });
      }
      return {
        empresas: comCampo(resultados[0], "email"),
        conteudos: comCampo(resultados[1], "empresaEmail").concat(comCampo(resultados[2], "empresaEmail"))
      };
    });
  }

  bridge.contarEmailsPublicos = function() {
    ensureConfigured();
    return buscarEmailsPublicos().then(function(achados) {
      return achados.empresas.length + achados.conteudos.length;
    });
  };

  // Pode ser repetida: cada empresa muda por inteiro ou nao muda.
  bridge.protegerEmailsGestor = function() {
    ensureConfigured();
    var remover = firebase.firestore.FieldValue.delete();

    return buscarEmailsPublicos().then(function(achados) {
      var passos = achados.empresas.map(function(doc) {
        return function() {
          var contatoRef = db.collection(collections.empresasContatos).doc(doc.id);
          return contatoRef.get().then(function(contato) {
            var batch = db.batch();
            if (!contato.exists) {
              batch.set(contatoRef, { email: doc.data().email, atualizadoEm: nowServer() });
            }
            batch.update(doc.ref, { email: remover, atualizadoEm: nowServer() });
            return batch.commit();
          });
        };
      });

      for (var i = 0; i < achados.conteudos.length; i += 400) {
        (function(parte) {
          passos.push(function() {
            var batch = db.batch();
            parte.forEach(function(doc) {
              batch.update(doc.ref, { empresaEmail: remover, atualizadoEm: nowServer() });
            });
            return batch.commit();
          });
        })(achados.conteudos.slice(i, i + 400));
      }

      return passos.reduce(function(anterior, passo) {
        return anterior.then(passo);
      }, Promise.resolve());
    });
  };

  bridge.listarCandidaturasGestor = function() {
    ensureConfigured();

    return db.collection(collections.candidaturas)
      .get()
      .then(function(snapshot) {
        return ordenarRecentes(snapshot.docs.map(normalizeSnapshot));
      });
  };

  bridge.atualizarEmpresaGestor = function(empresaId, dados) {
    ensureConfigured();

    var camposPermitidos = [
      "aprovado",
      "premium",
      "plano",
      "nome",
      "categoria",
      "descricao",
      "whatsapp",
      "telefone",
      "endereco",
      "instagram",
      "horario",
      "tags",
      "iniciais"
    ];
    var payload = {
      atualizadoEm: nowServer()
    };

    camposPermitidos.forEach(function(campo) {
      if (Object.prototype.hasOwnProperty.call(dados || {}, campo)) {
        payload[campo] = dados[campo];
      }
    });

    var empresaRef = db.collection(collections.empresas).doc(empresaId);
    if (typeof payload.aprovado !== "boolean") {
      return empresaRef.set(payload, { merge: true }).then(depoisDeAlterar);
    }

    // Vagas e ofertas guardam uma copia da aprovacao: precisam mudar junto com a empresa.
    return Promise.all([collections.vagas, collections.ofertas].map(function(nome) {
      return db.collection(nome).where("empresaId", "==", empresaId).get();
    })).then(function(resultados) {
      var refs = [];
      resultados.forEach(function(snapshot) {
        snapshot.docs.forEach(function(doc) {
          if (doc.data().empresaAprovada !== payload.aprovado) refs.push(doc.ref);
        });
      });

      // Um lote do Firestore aceita ate 500 gravacoes.
      function gravar(inicio) {
        var batch = db.batch();
        if (inicio === 0) batch.set(empresaRef, payload, { merge: true });
        refs.slice(inicio, inicio + 400).forEach(function(ref) {
          batch.update(ref, { empresaAprovada: payload.aprovado, atualizadoEm: nowServer() });
        });
        return batch.commit().then(function() {
          if (inicio + 400 < refs.length) return gravar(inicio + 400);
        });
      }
      return gravar(0).then(depoisDeAlterar);
    });
  };

  bridge.listarInteressesGestor = function() {
    ensureConfigured();

    return db.collection(collections.interessesPlanos).get().then(function(snapshot) {
      return ordenarRecentes(snapshot.docs.map(normalizeSnapshot));
    });
  };

  bridge.signOutEmpresa = function() {
    ensureConfigured();
    return auth.signOut();
  };

  bridge.signOutUsuario = function() {
    ensureConfigured();
    return auth.signOut();
  };

  bridge.signOutGestor = function() {
    ensureConfigured();
    return auth.signOut();
  };

  window.guiaFirebase = bridge;
})();
