package com.hghubx.video.infer

import org.json.JSONObject
import java.io.File
import java.security.MessageDigest

/** 模型清单（docs/watermark-npu-design.md §5.5，由 tools/wm-models/build_models.py 产出）。
 *  运行时按清单适配输入输出，不在代码里写死形状。 */
class TensorSpec(val name: String, val shape: IntArray, val fill: String?) {
    val count: Int get() = shape.fold(1) { a, b -> a * b }
}

class GoldenSpec(
    val file: String, val output: String, val stride: Int, val shape: IntArray,
    val meanAbsTol: Double, val maxAbsTol: Double,
)

class ModelManifest(
    val id: String,
    val entry: String,
    val files: Map<String, String>,
    val inputs: List<TensorSpec>,
    val outputName: String,
    val outputShape: IntArray,
    val golden: GoldenSpec?,
    val socs: List<String>,
    val purpose: String,
    /** p95 预算（毫秒）；清单没给就不做 too_slow 判定 */
    val budgetMs: Double?,
) {
    /** 修补模型的方形输入边长；非修补模型取第一个输入的宽 */
    val inputSize: Int get() = inputs.first().shape.last()

    /** 返回第一个缺失或哈希不符的文件及原因；全部一致返回 null。 */
    fun verify(dir: File): Pair<String, String>? {
        for ((name, want) in files) {
            val f = File(dir, name)
            if (!f.isFile) return name to "missing"
            if (!sha256(f).equals(want, ignoreCase = true)) return name to "mismatch"
        }
        return null
    }

    companion object {
        const val FILE = "manifest.json"

        fun load(dir: File): ModelManifest {
            val j = JSONObject(File(dir, FILE).readText())
            val files = LinkedHashMap<String, String>()
            j.getJSONObject("files").let { o -> o.keys().forEach { files[it] = o.getString(it) } }
            val inputs = ArrayList<TensorSpec>()
            j.getJSONObject("inputs").let { o ->
                o.keys().forEach { k ->
                    val s = o.getJSONObject(k)
                    inputs += TensorSpec(k, ints(s, "shape"), s.optString("fill").ifEmpty { null })
                }
            }
            val outs = j.getJSONObject("outputs")
            val outName = outs.keys().next()
            val g = j.optJSONObject("golden")?.let {
                GoldenSpec(it.getString("file"), it.getString("output"), it.getInt("stride"), ints(it, "shape"),
                    it.getDouble("meanAbsTol"), it.getDouble("maxAbsTol"))
            }
            val socs = ArrayList<String>()
            j.optJSONArray("socs")?.let { a -> for (i in 0 until a.length()) socs += a.getString(i) }
            val entry = j.getString("entry")
            require(entry in files && !entry.contains('/') && files.keys.none { it.contains('/') || it.contains("..") }) { "bad manifest paths" }
            require(g == null || (g.file in files && g.output == outName && g.stride > 0)) { "bad golden reference" }
            return ModelManifest(
                id = j.getString("id"), entry = entry, files = files, inputs = inputs,
                outputName = outName, outputShape = ints(outs.getJSONObject(outName), "shape"), golden = g,
                socs = socs, purpose = j.optString("purpose", "inpaint"),
                budgetMs = if (j.has("budgetMs") && !j.isNull("budgetMs")) j.getDouble("budgetMs") else null,
            )
        }

        private fun ints(o: JSONObject, key: String): IntArray {
            val a = o.getJSONArray(key)
            return IntArray(a.length()) { a.getInt(it) }
        }

        fun sha256(f: File): String {
            val md = MessageDigest.getInstance("SHA-256")
            f.inputStream().use { s ->
                val buf = ByteArray(1 shl 16)
                while (true) { val n = s.read(buf); if (n <= 0) break; md.update(buf, 0, n) }
            }
            return md.digest().joinToString("") { "%02x".format(it) }
        }
    }
}
