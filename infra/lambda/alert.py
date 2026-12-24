"""Lambda alerting: CloudWatch Logs (/ride/server) -> this function -> SNS email."""
import base64
import gzip
import json
import os

import boto3

sns = boto3.client("sns")


def handler(event, context):
    payload = json.loads(gzip.decompress(base64.b64decode(event["awslogs"]["data"])))
    if payload.get("messageType") != "DATA_MESSAGE":
        return {"sent": 0}  # CloudWatch control message
    messages = [e["message"] for e in payload["logEvents"]]
    try:
        what = json.loads(messages[0]).get("msg", "server error")
    except ValueError:
        what = "server error"
    sns.publish(
        TopicArn=os.environ["TOPIC_ARN"],
        Subject=f"[Dispatch26] {what}"[:100],
        Message="\n".join([f"Log group: {payload['logGroup']}", f"Events: {len(messages)}", "", *messages[:20]]),
    )
    print(json.dumps({"level": "info", "msg": "alert sent", "reason": what, "events": len(messages)}))
    return {"sent": len(messages)}
