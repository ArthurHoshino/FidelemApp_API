import { Router } from 'express';
import { GoogleGenerativeAI } from '@google/generative-ai';
import db from "../db/db.js";

const router = Router();

// Inicializa a IA com a sua chave
const genAI = new GoogleGenerativeAI(process.env.FIDELEM_GEMINI_API_KEY);

// Aliases oficiais rolling da API Gemini (sempre apontam para a versão ativa mais recente de cada tier no Free Tier)
const MODELOS_FALLBACK = [
    'gemini-flash-latest',
    'gemini-flash-lite-latest',
];

const MAX_TENTATIVAS_POR_MODELO = 2;
const DELAY_BASE_MS = 1000;
const STATUS_TROCA_IMEDIATA = new Set([404, 429, 503]);
const STATUS_RETRY = new Set([500, 502, 504]);

const aguardar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function enviarMensagemComRetryEFallback({ systemInstruction, historico, mensagemUsuario }) {
    let ultimoErro;

    for (const nomeModelo of MODELOS_FALLBACK) {
        const model = genAI.getGenerativeModel({
            model: nomeModelo,
            systemInstruction,
        });

        for (let tentativa = 1; tentativa <= MAX_TENTATIVAS_POR_MODELO; tentativa++) {
            try {
                // Inicializa o chat injetando a memória passada pelo Flutter
                const chat = model.startChat({
                    history: historico,
                    generationConfig: {
                        temperature: 0.7, // Criatividade equilibrada
                    },
                });

                const result = await chat.sendMessage(mensagemUsuario);
                return result.response.text();
            } catch (error) {
                ultimoErro = error;
                const status = error?.status;
                const deveTrocarDeModelo = STATUS_TROCA_IMEDIATA.has(status);
                const deveTentarNovamente = STATUS_RETRY.has(status);

                console.warn(
                    `[IA] Falha no modelo "${nomeModelo}" (tentativa ${tentativa}/${MAX_TENTATIVAS_POR_MODELO}) - Status: ${status ?? 'desconhecido'} - ${error?.message}`
                );

                // Em caso de congestionamento (503), limite de taxa (429) ou indisponibilidade (404),
                // troca imediatamente para o próximo modelo da lista sem insistir no modelo atual
                if (deveTrocarDeModelo) {
                    break;
                }

                // Se não for erro transitório de servidor (ex: 400, 401, 403), interrompe imediatamente
                if (!deveTentarNovamente) {
                    throw error;
                }

                // Aguarda antes de tentar novamente o mesmo modelo
                if (tentativa < MAX_TENTATIVAS_POR_MODELO) {
                    await aguardar(DELAY_BASE_MS * tentativa);
                }
            }
        }
    }

    throw ultimoErro;
}

router.post('/chat-receitas', async (req, res) => {
    try {
        // Recebe a nova pergunta, o histórico e os IDs de identificação do carrinho
        const { mensagemUsuario, historico = [], lcvensenhaid, lccarempresaid, itensCarrinho } = req.body;

        if (!mensagemUsuario) {
            return res.status(400).json({ error: 'A mensagem não pode estar vazia.' });
        }

        let systemInstructionText = "Você é um Chef virtual de supermercado. Responda de forma curta, amigável, acolhedora e sempre focada em culinária e aproveitamento de alimentos.";
        let listStr = "";

        // Tentar recuperar itens de carrinho informados diretamente no body
        if (itensCarrinho && Array.isArray(itensCarrinho) && itensCarrinho.length > 0) {
            listStr = itensCarrinho.map(item => `${item.quantidade}x ${item.nome}`).join(', ');
        }
        // Se não houver, tentar buscar no banco de dados se os IDs foram fornecidos
        else if (lcvensenhaid && lccarempresaid) {
            const cartQuery = `
                SELECT c.*, p."CDPRODNOME" 
                FROM "LCCARRINHO" c
                JOIN "CDPRODUTO" p ON p."CDPRODID" = c."LCCARPRODUTOID"
                WHERE c."LCCARSENHAID" = $1 AND c."LCCAREMPRESAID" = $2
            `;
            const cartResult = await db.query(cartQuery, [lcvensenhaid, lccarempresaid]);
            if (cartResult.rows.length > 0) {
                listStr = cartResult.rows.map(row => `${row.LCCARQUANTIDADE}x ${row.CDPRODNOME}`).join(', ');
            }
        }

        if (listStr) {
            systemInstructionText = `Você é um Chef virtual de supermercado. O usuário possui os seguintes itens no carrinho de compras: ${listStr}. Responda de forma curta, prestativa e amigável, sugerindo receitas criativas e práticas focadas no aproveitamento desses ingredientes do carrinho de compras, mas também respondendo a outras dúvidas culinárias se o usuário pedir.`;
        } else {
            systemInstructionText = `Você é um Chef virtual de supermercado. O usuário está com o carrinho vazio. Responda de forma curta, prestativa e amigável. Avise-o que ele pode colocar produtos no carrinho para receber sugestões de receitas personalizadas baseadas nos ingredientes dele, mas de qualquer forma ofereça receitas genéricas e boas baseadas no que ele digitar.`;
        }

        // Envia a nova mensagem com retry automático e fallback entre modelos ativos
        const respostaIA = await enviarMensagemComRetryEFallback({
            systemInstruction: systemInstructionText,
            historico,
            mensagemUsuario,
        });

        return res.status(200).json({ 
            sucesso: true, 
            resposta: respostaIA 
        });

    } catch (error) {
        console.error('Erro no Chat:', error);
        return res.status(500).json({ error: 'Não foi possível processar a mensagem agora.' });
    }
});

export default router;