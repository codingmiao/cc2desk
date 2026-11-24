// 自更新清单的验签公钥（ed25519，SPKI DER base64）。
// 对应私钥只在发布机本地（_pw/update-signing-key.pem，gitignored），绝不进仓库。
// 客户端只接受这把公钥签过的清单——用户自建的服务器/镜像也只能转发签名过的包。
// 换钥流程：先用旧钥签一个带新公钥的版本发出去，再停用旧钥。
export const UPDATE_PUBKEY_SPKI_B64 = 'MCowBQYDK2VwAyEA6ne5kl9VFRlXtfdk9clnemIuDw6kbOV4ukBkyQM0KIo='
