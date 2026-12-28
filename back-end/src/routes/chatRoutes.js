import express from "express";
import {
  listarUsuariosChat,
  listarConversas,
  listarGrupos,
  criarGrupo,
  atualizarGrupo,
  adicionarMembrosGrupo,
  removerMembroGrupo,
  excluirGrupo,
  listarMensagens,
  enviarMensagem,
  marcarComoLidas
} from "../controllers/chatController.js";
import { autenticar } from "../middleware/authMiddleware.js";
import { upload } from "../middleware/upload.js";

const router = express.Router();

/**
 * @swagger
 * tags:
 *   name: Chat
 *   description: Endpoints de comunicação interna, grupos e compartilhamento de chamados
 */

router.get("/usuarios", autenticar, listarUsuariosChat);
router.get("/conversas", autenticar, listarConversas);

// Grupos de Chat
router.get("/grupos", autenticar, listarGrupos);
router.post("/grupos", autenticar, criarGrupo);
router.put("/grupos/:grupoId", autenticar, atualizarGrupo);
router.post("/grupos/:grupoId/membros", autenticar, adicionarMembrosGrupo);
router.delete("/grupos/:grupoId/membros/:usuarioId", autenticar, removerMembroGrupo);
router.delete("/grupos/:grupoId", autenticar, excluirGrupo);

// Mensagens
router.get("/mensagens/:contatoId", autenticar, listarMensagens);
router.post("/mensagens", autenticar, upload.array("anexos", 5), enviarMensagem);
router.put("/mensagens/lidas/:contatoId", autenticar, marcarComoLidas);

export default router;
