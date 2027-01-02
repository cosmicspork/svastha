# Dynamic int8 quantization of the sentence model, run by build.ts.
# Needs: pip install onnxruntime==1.29.0 onnx==1.24.0
import sys

from onnxruntime.quantization import QuantType, quantize_dynamic

quantize_dynamic(sys.argv[1], sys.argv[2], weight_type=QuantType.QInt8)
